import { type ChildProcess, type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildSanitizedOAuthEnv } from "@tx-agent-kit/application/control-plane/worker";
import { Effect, Option, Schema } from "effect";
import type { ControlPlaneClient } from "./client";

/**
 * T3-Code-inspired interactive OAuth sign-in driver & provider auth status prober.
 * Never reads or stores raw OAuth tokens in Factorify: delegates sign-in to the native CLI
 * (`claude auth login`, `codex login --device-auth`, `agy login`, `pi auth login`), extracts
 * only validated HTTPS sign-in URLs / device codes, and forwards any user-pasted one-time code
 * directly to the CLI's stdin.
 */

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_ESCAPE = new RegExp(`${ESC}(?:\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|\\[[0-9;?]*[ -/]*[@-~])`, "gu");
const HTTPS_TOKEN = /https:\/\/\S+/gu;
const TRAILING_PUNCT = /[.,;:!?)>\]"']+$/u;
const DEVICE_CODE_RE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;

const ALLOWED_SIGN_IN_HOSTS =
  /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com|auth\.openai\.com|chatgpt\.com|openai\.com|accounts\.google\.com|google\.com)$/u;

const extractValidatedSignInUrl = (raw: string): string | undefined => {
  const cleaned = raw.replace(ANSI_ESCAPE, "");
  for (const match of cleaned.matchAll(HTTPS_TOKEN)) {
    const candidate = match[0].replace(TRAILING_PUNCT, "");
    if (candidate.length > 4096) continue;
    try {
      const parsed = new URL(candidate);
      if (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        ALLOWED_SIGN_IN_HOSTS.test(parsed.hostname)
      ) {
        return candidate;
      }
    } catch {
      // Ignore malformed URL tokens
    }
  }
  return undefined;
};

const extractDeviceUserCode = (raw: string): string | undefined => {
  const cleaned = raw.replace(ANSI_ESCAPE, "");
  const m = DEVICE_CODE_RE.exec(cleaned);
  return m?.[1];
};

const runQuickCommand = (
  bin: string,
  args: ReadonlyArray<string>,
  timeoutMs = 6000,
): Promise<{ code: number; stdout: string }> =>
  new Promise((resolve) => {
    execFile(
      bin,
      [...args],
      { env: buildSanitizedOAuthEnv(process.env), timeout: timeoutMs },
      (err, stdout) => {
        const exitCode = err && "code" in err && typeof err.code === "number" ? err.code : err ? 1 : 0;
        resolve({ code: exitCode, stdout: String(stdout ?? "") });
      },
    );
  });

const decodeClaudeAuthStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      loggedIn: Schema.optional(Schema.Boolean),
      email: Schema.optional(Schema.NullOr(Schema.String)),
      subscriptionType: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);
const decodePiAuth = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/** Probe local CLI OAuth readiness without reading any ~/Desktop symlinks or secrets. */
export const probeLocalProviderOAuthStatuses = async (): Promise<
  ReadonlyArray<{
    readonly providerId: string;
    readonly oauthStatus: "authenticated" | "unauthenticated" | "unknown";
    readonly oauthAccount?: string | null;
  }>
> => {
  const home = homedir();
  const out: Array<{
    readonly providerId: string;
    readonly oauthStatus: "authenticated" | "unauthenticated" | "unknown";
    readonly oauthAccount?: string | null;
  }> = [];

  const claudeStatus = decodeClaudeAuthStatus((await runQuickCommand("claude", ["auth", "status"], 6000)).stdout.trim());
  out.push(
    Option.match(claudeStatus, {
      onNone: () => ({ providerId: "claude", oauthStatus: "unknown", oauthAccount: null }),
      onSome: (status) => ({
        providerId: "claude",
        oauthStatus: status.loggedIn ? "authenticated" : "unauthenticated",
        oauthAccount: status.email ?? status.subscriptionType ?? null,
      }),
    }),
  );

  try {
    const codexAuth = join(home, ".codex", "auth.json");
    if (existsSync(codexAuth)) {
      const raw = readFileSync(codexAuth, "utf8");
      const hasToken = raw.includes("access_token") || raw.includes("tokens");
      out.push({
        providerId: "codex",
        oauthStatus: hasToken ? "authenticated" : "unauthenticated",
        oauthAccount: hasToken ? "ChatGPT OAuth" : null,
      });
    } else {
      out.push({ providerId: "codex", oauthStatus: "unauthenticated", oauthAccount: null });
    }
  } catch {
    out.push({ providerId: "codex", oauthStatus: "unknown", oauthAccount: null });
  }

  try {
    // agy has no sign-in status command: a working binary says it is installed, not signed in.
    const agyRes = await runQuickCommand("agy", ["--version"], 4000);
    out.push({
      providerId: "agy",
      oauthStatus: agyRes.code === 0 ? "unknown" : "unauthenticated",
      oauthAccount: agyRes.code === 0 ? `agy ${agyRes.stdout.trim()} installed (sign-in not checked)` : null,
    });
  } catch {
    out.push({ providerId: "agy", oauthStatus: "unknown", oauthAccount: null });
  }

  try {
    const piAuth = join(home, ".pi", "agent", "auth.json");
    if (existsSync(piAuth)) {
      const keys = Option.map(decodePiAuth(readFileSync(piAuth, "utf8")), Object.keys);
      out.push(
        Option.match(keys, {
          onNone: () => ({ providerId: "pi", oauthStatus: "unknown", oauthAccount: null }),
          onSome: (names) => ({
            providerId: "pi",
            oauthStatus: names.length > 0 ? "authenticated" : "unauthenticated",
            oauthAccount: names.length > 0 ? names.join(", ") : null,
          }),
        }),
      );
    } else {
      out.push({ providerId: "pi", oauthStatus: "unauthenticated", oauthAccount: null });
    }
  } catch {
    out.push({ providerId: "pi", oauthStatus: "unknown", oauthAccount: null });
  }

  return out;
};

interface ActiveLoginProc {
  readonly flowId: string;
  readonly providerId: string;
  readonly child: ChildProcess;
  readonly timer: ReturnType<typeof setTimeout>;
}

const loginCommandForProtocol = (
  protocol: string,
  binaryPath: string | null,
): { readonly bin: string; readonly args: ReadonlyArray<string> } => {
  if (protocol === "claude-agent-rpc") {
    return { bin: binaryPath || "claude", args: ["auth", "login"] };
  }
  if (protocol === "codex-app-server") {
    return { bin: binaryPath || "codex", args: ["login", "--device-auth"] };
  }
  if (protocol === "acp") {
    return { bin: binaryPath || "agy", args: ["login"] };
  }
  return { bin: binaryPath || "pi", args: ["auth", "login"] };
};

/** Start a login CLI. spawn throws at once for an invalid path or env; a missing program is an "error" event later. */
const spawnLogin = (
  spec: { readonly bin: string; readonly args: ReadonlyArray<string> },
  env: Record<string, string>,
): Effect.Effect<ChildProcessWithoutNullStreams, string> =>
  Effect.try({
    try: () => {
      const child = spawn(spec.bin, [...spec.args], { env, stdio: ["pipe", "pipe", "pipe"] });
      // Listen from the first moment: an "error" event nobody hears would crash the worker.
      child.on("error", () => undefined);
      return child;
    },
    catch: (err) => (err instanceof Error ? err.message : String(err)),
  });

export const createWorkerOAuthManager = (
  client: Pick<ControlPlaneClient, "pollOAuthFlows" | "updateOAuthFlow">,
  workerId: string,
  runBg: (effect: Effect.Effect<void>) => void,
) => {
  const active = new Map<string, ActiveLoginProc>();
  const decoder = new TextDecoder();

  const cleanup = (flowId: string) => {
    const entry = active.get(flowId);
    if (!entry) return;
    clearTimeout(entry.timer);
    active.delete(flowId);
    if (!entry.child.killed) {
      try {
        entry.child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  };

  const reportStatuses = (): Effect.Effect<void> =>
    Effect.promise(() => probeLocalProviderOAuthStatuses()).pipe(
      Effect.flatMap((providerStatuses) => client.updateOAuthFlow({ providerStatuses }).pipe(Effect.ignore)),
      Effect.ignore,
    );

  const pollAndDrive = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const poll = yield* client.pollOAuthFlows(workerId).pipe(Effect.orElseSucceed(() => null));
      if (!poll) return;

      for (const flowId of poll.cancelledFlowIds) {
        cleanup(flowId);
      }

      for (const item of poll.submittedCodes) {
        const entry = active.get(item.flowId);
        if (entry?.child.stdin && !entry.child.stdin.destroyed) {
          entry.child.stdin.write(`${item.code.trim()}\n`);
        }
      }

      for (const flow of poll.pendingFlows) {
        if (active.has(flow.flowId)) continue;
        const spec = loginCommandForProtocol(flow.protocol, flow.binaryPath);
        const env: Record<string, string> = {
          ...buildSanitizedOAuthEnv(process.env),
          BROWSER: "echo",
        };
        if (flow.homePath) {
          if (flow.protocol === "claude-agent-rpc") env.CLAUDE_CONFIG_DIR = flow.homePath;
          else if (flow.protocol === "codex-app-server") env.CODEX_HOME = flow.homePath;
          else if (flow.protocol === "pi-rpc") env.PI_CODING_AGENT_DIR = flow.homePath;
        }

        const started = yield* spawnLogin(spec, env).pipe(Effect.result);
        if (started._tag === "Failure") {
          runBg(
            client
              .updateOAuthFlow({
                flowId: flow.flowId,
                status: "failed",
                detailMessage: `Failed to start ${spec.bin}: ${started.failure}`,
              })
              .pipe(Effect.ignore),
          );
          continue;
        }
        const child = started.success;
        // A login CLI that has exited raises EPIPE when a code is pasted; its exit handler reports it.
        child.stdin.on("error", () => undefined);

        let foundUrl: string | undefined;
        let foundCode: string | undefined;
        let combined = "";

        const handleChunk = (chunk: Uint8Array) => {
          combined += decoder.decode(chunk, { stream: true });
          const url = extractValidatedSignInUrl(combined);
          const userCode = extractDeviceUserCode(combined);
          if ((url && url !== foundUrl) || (userCode && userCode !== foundCode)) {
            foundUrl = url ?? foundUrl;
            foundCode = userCode ?? foundCode;
            runBg(
              client
                .updateOAuthFlow({
                  flowId: flow.flowId,
                  status: "awaiting_code",
                  signInUrl: foundUrl ?? null,
                  userCode: foundCode ?? null,
                  detailMessage: foundCode
                    ? `Open the sign-in link and enter device code ${foundCode}.`
                    : "Open the sign-in link in your browser. If prompted with a one-time code, paste it below.",
                })
                .pipe(Effect.ignore),
            );
          }
        };

        child.stdout.on("data", handleChunk);
        child.stderr.on("data", handleChunk);

        child.on("error", (err) => {
          cleanup(flow.flowId);
          runBg(
            client
              .updateOAuthFlow({
                flowId: flow.flowId,
                status: "failed",
                detailMessage: `Failed to start ${spec.bin}: ${err.message}`,
              })
              .pipe(Effect.ignore),
          );
        });

        child.on("close", (code) => {
          cleanup(flow.flowId);
          const ok = code === 0;
          runBg(
            client
              .updateOAuthFlow({
                flowId: flow.flowId,
                status: ok ? "authenticated" : "failed",
                detailMessage: ok
                  ? `Signed in via ${spec.bin} OAuth.`
                  : `${spec.bin} sign-in exited with code ${code ?? 1}.`,
              })
              .pipe(
                Effect.flatMap(() => reportStatuses()),
                Effect.ignore,
              ),
          );
        });

        const timer = setTimeout(() => {
          cleanup(flow.flowId);
          runBg(
            client
              .updateOAuthFlow({
                flowId: flow.flowId,
                status: "failed",
                detailMessage: "OAuth sign-in timed out after 5 minutes. Start sign-in again.",
              })
              .pipe(Effect.ignore),
          );
        }, 300_000);

        active.set(flow.flowId, { flowId: flow.flowId, providerId: flow.providerId, child, timer });
      }
    }).pipe(
      // Runs from a timer with `void runPromise`: a defect here must be logged, never exit the worker.
      Effect.catchDefect((defect) => Effect.logError("OAuth poll failed unexpectedly", String(defect))),
    );

  return {
    reportStatuses,
    pollAndDrive,
    stopAll: () => {
      const ids = Array.from(active.keys());
      for (const flowId of ids) {
        cleanup(flowId);
      }
    },
  };
};
