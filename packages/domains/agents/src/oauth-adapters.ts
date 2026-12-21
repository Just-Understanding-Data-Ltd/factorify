import { spawn } from "node:child_process";
import { Data, Effect } from "effect";
import {
  type AgentProtocolKind,
  type AgentThreadEvent,
  assertNoAnthropicApiKey,
} from "./protocol";

export interface SessionRecord {
  readonly sessionId: string;
  readonly protocol: AgentProtocolKind;
  readonly providerId: string;
  readonly nativeSessionId: string;
  readonly workspacePath: string;
  readonly parentSessionId?: string;
  readonly forkedFromTurn?: number;
}

export interface AgentExecRequest {
  readonly sessionId: string;
  readonly protocol: AgentProtocolKind;
  readonly providerId: string;
  readonly model: string;
  readonly prompt: string;
  readonly workspacePath: string;
  readonly nativeSessionId?: string;
  readonly fork?: boolean;
  readonly timeoutMs?: number;
  readonly piSessionDir?: string;
  /** Explicit user-configured BYOK API key (only injected when authMode === "api_key"). */
  readonly byokApiKey?: string;
  readonly byokBaseUrl?: string;
  /** Optional isolated HOME / config directories so background daemons skip TCC-protected symlinks. */
  readonly isolatedHomeDir?: string;
  readonly codexHomeDir?: string;
  readonly piAgentDir?: string;
}

export interface AgentExecResult {
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly outputText: string;
  readonly events: ReadonlyArray<AgentThreadEvent>;
  readonly rateLimited: boolean;
  readonly exitCode: number;
}

export class AgentAdapterError extends Data.TaggedError("AgentAdapterError")<{
  readonly protocol: AgentProtocolKind;
  readonly message: string;
  readonly retryable: boolean;
}> {}

export interface SpawnSpec {
  readonly bin: string;
  readonly args: ReadonlyArray<string>;
  readonly stdinText?: string;
}

const HOST_SESSION_VARS_TO_STRIP = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "ELECTRON_RUN_AS_NODE",
  // The studio worker's own credentials: an agent or login CLI must never see or reuse them.
  "FACTORIFY_WORKER_TOKEN",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "ELEVENLABS_API_KEY",
]);

/** Build the sanitized OAuth subprocess environment: strips host ANTHROPIC_API_KEY, nested session vars and the worker's own secrets. */
export const buildSanitizedOAuthEnv = (
  baseEnv: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (HOST_SESSION_VARS_TO_STRIP.has(k)) continue;
    out[k] = v;
  }
  return out;
};

/**
 * Build the subprocess environment for an agent turn.
 * Always strips ambient host ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN first.
 * Only injects a provider API key when the user explicitly configured a separate BYOK credential.
 */
export const buildAgentSubprocessEnv = (
  req: Pick<
    AgentExecRequest,
    "protocol" | "byokApiKey" | "byokBaseUrl" | "isolatedHomeDir" | "codexHomeDir" | "piAgentDir"
  >,
  baseEnv: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => {
  const out: Record<string, string> = { ...buildSanitizedOAuthEnv(baseEnv) };
  if (req.isolatedHomeDir) out.HOME = req.isolatedHomeDir;
  if (req.codexHomeDir) out.CODEX_HOME = req.codexHomeDir;
  if (req.piAgentDir) out.PI_CODING_AGENT_DIR = req.piAgentDir;

  const byok = req.byokApiKey?.trim();
  if (byok) {
    if (req.protocol === "claude-agent-rpc") {
      out.ANTHROPIC_API_KEY = byok;
      if (req.byokBaseUrl) out.ANTHROPIC_BASE_URL = req.byokBaseUrl;
    } else if (req.protocol === "codex-app-server") {
      out.OPENAI_API_KEY = byok;
      if (req.byokBaseUrl) out.OPENAI_BASE_URL = req.byokBaseUrl;
    } else if (req.protocol === "acp") {
      out.GEMINI_API_KEY = byok;
    } else if (req.protocol === "openai-compat") {
      out.OPENAI_API_KEY = byok;
      if (req.byokBaseUrl) out.OPENAI_BASE_URL = req.byokBaseUrl;
    }
  }
  return out;
};

const isDefaultAutoModel = (model: string): boolean => {
  const m = model.trim().toLowerCase();
  return !m || m === "auto" || m === "default";
};

/** Build CLI invocation for all 4 agent protocols with native session resume/fork support. */
export const buildProtocolSpawnSpec = (req: AgentExecRequest): SpawnSpec => {
  if (req.protocol === "claude-agent-rpc") {
    const modelArg = req.model.replace(/^claude-cli:/, "").trim();
    const args: Array<string> = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--setting-sources",
      "",
      "--settings",
      JSON.stringify({ disableAllHooks: true }),
      "--permission-mode",
      "dontAsk",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--model",
      isDefaultAutoModel(modelArg) ? "sonnet" : modelArg,
    ];
    if (req.nativeSessionId) {
      args.push("--resume", req.nativeSessionId);
      if (req.fork) args.push("--fork-session");
    }
    return { bin: "claude", args, stdinText: `${req.prompt}\n` };
  }

  if (req.protocol === "acp") {
    const modelArg = req.model.replace(/^(acp|agy|gemini):/, "").trim();
    const args: Array<string> = ["--output-format", "stream-json", "--disable-slash-commands"];
    if (!isDefaultAutoModel(modelArg) && modelArg !== "gemini-2.5-pro") {
      args.push("--model", modelArg);
    }
    if (req.nativeSessionId && !req.fork) {
      args.push("--conversation", req.nativeSessionId);
    }
    args.push(`--print=${req.prompt}`);
    return { bin: "agy", args };
  }

  if (req.protocol === "codex-app-server") {
    const modelArg = req.model.replace(/^codex:/, "").trim();
    const modelArgs = !isDefaultAutoModel(modelArg) && modelArg !== "gpt-5.4-codex" ? ["--model", modelArg] : [];
    if (req.nativeSessionId) {
      // `exec resume` and `exec fork` have no --sandbox flag; the config override keeps them
      // read-only whatever the copied ~/.codex/config.toml says.
      const subcmd = req.fork ? "fork" : "resume";
      return {
        bin: "codex",
        args: [
          "exec",
          subcmd,
          req.nativeSessionId,
          "--json",
          "--skip-git-repo-check",
          "-c",
          'sandbox_mode="read-only"',
          ...modelArgs,
          req.prompt,
        ],
      };
    }
    const args: Array<string> = ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", ...modelArgs];
    args.push(req.prompt);
    return { bin: "codex", args };
  }

  // pi-rpc
  const modelArg = req.model.replace(/^pi:/, "").trim();
  const args: Array<string> = [
    "--print",
    "--mode",
    "json",
    "--no-extensions",
    "--no-tools",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
  ];
  if (req.piSessionDir) {
    args.push("--session-dir", req.piSessionDir);
  }
  if (!isDefaultAutoModel(modelArg) && modelArg !== "pi-default") {
    args.push("--model", modelArg);
  }
  if (req.byokApiKey?.trim()) {
    args.push("--api-key", req.byokApiKey.trim());
  }
  if (req.nativeSessionId) {
    args.push(req.fork ? "--fork" : "--session", req.nativeSessionId);
  }
  args.push(req.prompt);
  return { bin: "pi", args };
};

/** Extract native harness session ID from JSONL/stdout streams for canonical SessionStore mapping. */
export const extractNativeSessionId = (
  protocol: AgentProtocolKind,
  stdout: string,
  fallbackId: string,
): string => {
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    if (protocol === "claude-agent-rpc" && trimmed.includes('"session_id"')) {
      const m = /"session_id"\s*:\s*"([^"]+)"/.exec(trimmed);
      if (m?.[1]) return m[1];
    }
    if (protocol === "acp" && (trimmed.includes('"conversation_id"') || trimmed.includes('"conversationId"'))) {
      const m = /"conversation_?[iI]d"\s*:\s*"([^"]+)"/.exec(trimmed);
      if (m?.[1]) return m[1];
    }
    if (protocol === "codex-app-server" && trimmed.includes('"thread_id"')) {
      const m = /"thread_id"\s*:\s*"([^"]+)"/.exec(trimmed);
      if (m?.[1]) return m[1];
    }
    if (protocol === "pi-rpc") {
      if (trimmed.includes('"sessionFile"')) {
        const m = /"sessionFile"\s*:\s*"([^"]+)"/.exec(trimmed);
        if (m?.[1]) return m[1];
      }
      if (trimmed.includes('"type":"session"') || trimmed.includes('"type": "session"')) {
        const m = /"id"\s*:\s*"([^"]+)"/.exec(trimmed);
        if (m?.[1]) return m[1];
      }
    }
  }
  return fallbackId;
};

const isRateLimitText = (text: string): boolean =>
  /rate.?limit|429|quota.?exceeded|hit your (usage )?limit|usage limit|overloaded|capacity/i.test(text);

export const executeOAuthAgentTurn = (
  req: AgentExecRequest,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<AgentExecResult, AgentAdapterError> =>
  Effect.gen(function* () {
    const cleanEnv = buildAgentSubprocessEnv(req, env);
    if (!req.byokApiKey) {
      yield* assertNoAnthropicApiKey(cleanEnv).pipe(
        Effect.mapError(
          (e) => new AgentAdapterError({ protocol: req.protocol, message: e.message, retryable: false }),
        ),
      );
    }

    const spec = buildProtocolSpawnSpec(req);
    const runOut = yield* Effect.callback<{
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
    }>((resume) => {
      const child = spawn(spec.bin, [...spec.args], {
        cwd: req.workspacePath,
        env: cleanEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
      }, req.timeoutMs ?? 600_000);

      child.stdout?.on("data", (d: Buffer) => {
        stdout += String(d);
      });
      child.stderr?.on("data", (d: Buffer) => {
        stderr += String(d);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resume(Effect.succeed({ exitCode: 127, stdout, stderr: err.message }));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resume(Effect.succeed({ exitCode: code ?? 1, stdout, stderr }));
      });
      // A child that exits before reading its prompt raises EPIPE here; its exit status reports the failure.
      child.stdin?.on("error", () => undefined);
      if (spec.stdinText) {
        child.stdin?.write(spec.stdinText);
      }
      child.stdin?.end();
    });

    const nativeId = extractNativeSessionId(
      req.protocol,
      runOut.stdout,
      req.nativeSessionId ?? `${req.protocol}:${req.sessionId}`,
    );
    const rateLimited = isRateLimitText(runOut.stderr) || isRateLimitText(runOut.stdout);
    const events: Array<AgentThreadEvent> = [
      {
        _tag: "TurnStarted" as const,
        threadId: req.sessionId,
        turnId: "t1",
        providerSlug: req.providerId,
        protocol: req.protocol,
        model: req.model,
        at: new Date().toISOString(),
      },
    ];
    if (rateLimited) {
      events.push({ _tag: "RateLimited" as const, threadId: req.sessionId, providerSlug: req.providerId, retryAfterSec: 60 });
    } else if (runOut.exitCode === 0) {
      events.push({
        _tag: "TurnCompleted" as const,
        threadId: req.sessionId,
        providerSlug: req.providerId,
        model: req.model,
        numTurns: 1,
        inputTokens: 0,
        outputTokens: 0,
      });
    } else {
      events.push({
        _tag: "TurnFailed",
        threadId: req.sessionId,
        providerSlug: req.providerId,
        reason: runOut.stderr.slice(0, 300) || `exit ${runOut.exitCode}`,
        retryable: true,
      });
    }

    return {
      sessionId: req.sessionId,
      nativeSessionId: nativeId,
      outputText: runOut.stdout,
      events,
      rateLimited,
      exitCode: runOut.exitCode,
    };
  });

export const buildFailoverPrompt = (
  originalPrompt: string,
  priorEvents: ReadonlyArray<AgentThreadEvent>,
): string => {
  const summary = priorEvents.map((e) => e._tag).join(" -> ");
  return `${originalPrompt}\n\n[Failover Handoff Context]\n${summary}`;
};
