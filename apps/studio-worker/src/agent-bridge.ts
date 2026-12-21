import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_KILL_GRACE_MS,
  type AgentProtocolKind,
  agentWorkspacePath,
  buildAgentSubprocessEnv,
  buildProtocolSpawnSpec,
  normalizeProtocolLine,
  pendingOperatorTurn,
  spawnUnlessAborted,
} from "@tx-agent-kit/application/control-plane/worker";
import { Duration, Effect } from "effect";
import type { ClaimedRun, ControlPlaneClient, ProviderCredential } from "./client";
import type { ExecutionOutcome } from "./executors";
import { safeCopyIfNotDesktop } from "./harness-files";

const toProtocol = (raw: string | undefined): AgentProtocolKind => {
  if (
    raw === "claude-agent-rpc" ||
    raw === "codex-app-server" ||
    raw === "acp" ||
    raw === "pi-rpc" ||
    raw === "openai-compat"
  ) {
    return raw;
  }
  return "claude-agent-rpc";
};

const defaultModelForProtocol = (protocol: AgentProtocolKind): string => {
  if (protocol === "claude-agent-rpc") return "sonnet";
  if (protocol === "codex-app-server") return "auto";
  if (protocol === "acp") return "auto";
  if (protocol === "pi-rpc") return "auto";
  return "gpt-4o-mini";
};

const providerForProtocol = (protocol: AgentProtocolKind): string => {
  if (protocol === "claude-agent-rpc") return "claude";
  if (protocol === "codex-app-server") return "codex";
  if (protocol === "acp") return "agy";
  if (protocol === "pi-rpc") return "pi";
  return "openai-compat";
};

/**
 * Prepare an isolated HOME + harness config tree with zero ~/Desktop symlinks so
 * macOS launchd / background daemons never block on macOS TCC Desktop prompts.
 */
const prepareIsolatedHarnessDirs = (
  protocol: AgentProtocolKind,
): {
  readonly isolatedHomeDir?: string;
  readonly codexHomeDir?: string;
  readonly piAgentDir?: string;
  readonly piSessionDir?: string;
} => {
  if (protocol === "claude-agent-rpc" || protocol === "openai-compat") {
    // Claude Code uses macOS Keychain via real HOME and skips ~/Desktop via --setting-sources ""
    return {};
  }

  const realHome = homedir();
  const isoHome = join(tmpdir(), "factorify-harness-home");
  const codexHome = join(isoHome, ".codex");
  const piAgentDir = join(isoHome, ".pi", "agent");
  const piSessionDir = join(isoHome, ".pi", "sessions");
  const geminiDir = join(isoHome, ".gemini");
  const configDir = join(isoHome, ".config");

  for (const dir of [isoHome, codexHome, piAgentDir, piSessionDir, geminiDir, configDir]) {
    mkdirSync(dir, { recursive: true });
  }

  // Symlink ~/Library so macOS Keychain & Application Support remain accessible
  const libLink = join(isoHome, "Library");
  if (!existsSync(libLink) && existsSync(join(realHome, "Library"))) {
    try {
      symlinkSync(join(realHome, "Library"), libLink);
    } catch {
      // Ignore if already exists
    }
  }

  if (protocol === "codex-app-server") {
    safeCopyIfNotDesktop(join(realHome, ".codex", "auth.json"), join(codexHome, "auth.json"));
    safeCopyIfNotDesktop(join(realHome, ".codex", "config.toml"), join(codexHome, "config.toml"));
    return { isolatedHomeDir: isoHome, codexHomeDir: codexHome };
  }

  if (protocol === "pi-rpc") {
    safeCopyIfNotDesktop(join(realHome, ".pi", "agent", "auth.json"), join(piAgentDir, "auth.json"));
    safeCopyIfNotDesktop(join(realHome, ".pi", "agent", "settings.json"), join(piAgentDir, "settings.json"));
    // Prefer non-Desktop cached models.json staged during studio-worker deploy
    const cachedModels = join(realHome, ".local", "opt", "factorify", "pi-models.json");
    if (existsSync(cachedModels)) {
      safeCopyIfNotDesktop(cachedModels, join(piAgentDir, "models.json"));
    } else {
      safeCopyIfNotDesktop(join(realHome, ".pi", "agent", "models.json"), join(piAgentDir, "models.json"));
    }
    return { isolatedHomeDir: isoHome, piAgentDir, piSessionDir };
  }

  // acp / agy: link non-Desktop entries from ~/.gemini and ~/.config
  for (const dirName of [".gemini", ".config"] as const) {
    const srcDir = join(realHome, dirName);
    const dstDir = join(isoHome, dirName);
    if (!existsSync(srcDir)) continue;
    try {
      for (const entry of readdirSync(srcDir)) {
        if (entry === "GEMINI.md" || entry === "config") continue;
        const dstEntry = join(dstDir, entry);
        if (existsSync(dstEntry)) continue;
        const srcEntry = join(srcDir, entry);
        const st = lstatSync(srcEntry);
        if (st.isSymbolicLink()) {
          const target = readlinkSync(srcEntry);
          if (target.includes("/Desktop/")) continue;
        }
        symlinkSync(srcEntry, dstEntry);
      }
    } catch {
      // Ignore unreadable entries
    }
  }
  return { isolatedHomeDir: isoHome };
};

const MAX_STDERR_CHARS = 4000;

/** Default parent folder for per-attempt agent workspaces; the worker sweeps stale ones. */
export const DEFAULT_AGENT_WORKSPACE_ROOT = join(tmpdir(), "factorify-agent-workspaces");

/**
 * Inspect a claimed run to see if it was queued/resumed by an operator sending a chat turn
 * in the T3-style Agent Thread drawer. If the latest message in agentThread is a pending
 * operator turn (text or attachments), execute the real CLI harness (OAuth default or opt-in
 * BYOK API key), stream normalized T3 items live back to the control plane, and persist the
 * final assistant reply.
 */
export const tryExecutePendingAgentTurn = (
  run: ClaimedRun,
  client: ControlPlaneClient,
  opts?: { readonly workspacePath?: string; readonly signal?: AbortSignal },
): Effect.Effect<ExecutionOutcome | null> =>
  Effect.gen(function* () {
    const read = yield* client.getRunHierarchy(run.id).pipe(Effect.result);
    // Only a successful read with no pending chat turn falls through to the render pipeline;
    // an unreadable hierarchy must not start a paid render in place of the operator's turn.
    if (read._tag === "Failure") {
      return {
        ok: false,
        stageId: run.current_stage || "build",
        stageKind: "agent",
        durationMs: 0,
        errorSignature: "hierarchy_unavailable",
        errorMessage: `Could not read run hierarchy: ${read.failure.message}`,
      };
    }
    const hierarchy = read.success;
    const latestMsg = pendingOperatorTurn(hierarchy.agentThread);
    if (latestMsg === undefined) return null;
    const workspacePath = agentWorkspacePath(
      opts?.workspacePath && opts.workspacePath !== "/" ? opts.workspacePath : DEFAULT_AGENT_WORKSPACE_ROOT,
      run.id,
      run.attempts,
    );
    // The run id names the agent's workspace folder; "." or ".." would put the CLI in its parent.
    if (workspacePath === undefined) {
      return {
        ok: false,
        stageId: run.current_stage || "build",
        stageKind: "agent",
        durationMs: 0,
        errorSignature: "invalid_run_id",
        errorMessage: "Rejected unsafe runId on worker",
      };
    }

    const t0 = Date.now();
    const session = hierarchy.sessions.find((s) => s.session_id === latestMsg.session_id) ?? hierarchy.sessions[0];
    const protocol = toProtocol(session?.protocol);
    const providerId = session?.provider_id && session.provider_id !== "agent-bridge" ? session.provider_id : providerForProtocol(protocol);
    const sessionId = latestMsg.session_id;
    const stageId = latestMsg.stage_id || run.current_stage || "build";
    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    mkdirSync(workspacePath, { recursive: true });

    // Resolve optional user-configured BYOK API key from the separate encrypted credentials store
    const cred = yield* client
      .resolveProviderCredential(providerId)
      .pipe(Effect.orElseSucceed((): ProviderCredential => ({ providerId, authMode: "oauth" })));
    const authMode = cred.authMode === "api_key" && cred.apiKey ? "api_key" : "oauth";

    const isolatedDirs = prepareIsolatedHarnessDirs(protocol);

    const instruction = latestMsg.content_text.trim();
    const promptParts = [
      `You are operating inside Factorify workflow run "${run.id}" (factory: ${run.factory_id}, stage: ${stageId}, title: ${run.title}).`,
      ...(instruction.length > 0 ? [`Operator instruction:`, instruction] : [`The operator sent attached media without any text.`]),
    ];
    if (latestMsg.attachments_json && latestMsg.attachments_json !== "[]") {
      promptParts.push(`Attached media metadata: ${latestMsg.attachments_json}`);
    }
    const fullPrompt = promptParts.join("\n\n");

    const modelToUse =
      (cred.defaultModel && cred.defaultModel.trim().length > 0 ? cred.defaultModel.trim() : undefined) ??
      defaultModelForProtocol(protocol);

    // A turn resumes its own session's native conversation. A fork session has none until its
    // first turn runs, so that turn forks the parent's native conversation (same protocol).
    // agy cannot fork a conversation, so its fork turns always start fresh.
    const ownNativeId =
      session?.native_session_id && session.native_session_id !== sessionId ? session.native_session_id : undefined;
    const parentSession =
      latestMsg.mode === "fork" && ownNativeId === undefined && session?.parent_session_id
        ? hierarchy.sessions.find((s) => s.session_id === session.parent_session_id && toProtocol(s.protocol) === protocol)
        : undefined;
    // A native fork copies the parent's whole conversation, so it is used only when the fork
    // point is the parent's latest turn; forking from an earlier turn starts fresh.
    const parentTipTurn = parentSession
      ? Math.max(0, ...hierarchy.agentThread.filter((m) => m.session_id === parentSession.session_id).map((m) => m.turn_index))
      : 0;
    const forksAtParentTip =
      session?.forked_from_turn === undefined || session.forked_from_turn === null || session.forked_from_turn >= parentTipTurn;
    const parentNativeId =
      forksAtParentTip && parentSession?.native_session_id && parentSession.native_session_id !== parentSession.session_id
        ? parentSession.native_session_id
        : undefined;
    const resumeFromNativeId = ownNativeId ?? parentNativeId;

    const execReq = {
      sessionId,
      protocol,
      providerId,
      model: modelToUse,
      prompt: fullPrompt,
      workspacePath,
      fork: ownNativeId === undefined && parentNativeId !== undefined,
      ...(resumeFromNativeId !== undefined ? { nativeSessionId: resumeFromNativeId } : {}),
      ...(authMode === "api_key" && cred.apiKey ? { byokApiKey: cred.apiKey } : {}),
      ...(cred.baseUrl ? { byokBaseUrl: cred.baseUrl } : {}),
      ...isolatedDirs,
    };

    const spec = buildProtocolSpawnSpec(execReq);
    const spawnEnv = buildAgentSubprocessEnv(execReq, process.env);

    // Once the lease is lost (abort), this attempt no longer owns the run: start nothing and
    // write nothing to its transcript, which the new attempt is now working on.
    const leaseLost = (): ExecutionOutcome => ({
      ok: false,
      stageId,
      stageKind: "agent",
      durationMs: Date.now() - t0,
      providerId,
      costMillicents: 0,
      errorSignature: "lease_lost",
      errorMessage: "Agent turn stopped: this attempt no longer holds the run's lease",
    });
    if (opts?.signal?.aborted) return leaseLost();

    // Notify drawer immediately that the agent turn is streaming live
    yield* client
      .postStreamEvent(run.id, {
        itemId: `${turnId}_msg`,
        sessionId,
        stageId,
        protocol,
        turnIndex: latestMsg.turn_index,
        itemType: "message_delta",
        status: "inProgress",
        title: "Assistant response",
        detailText: "",
      })
      .pipe(Effect.ignore);

    const services = yield* Effect.context<never>();
    const runEffect = Effect.runPromiseWith(services);
    // Stream events are posted one at a time, in order: concurrent posts let a slow request
    // land a delta after a later one, or after the final "completed" message.
    // Once the turn stops waiting for them (drained, timed out or lease lost), queued events are
    // dropped so none lands after the final message.
    let streamPosts: Promise<void> = Promise.resolve();
    let streamClosed = false;
    const postStreamInOrder = (payload: Parameters<typeof client.postStreamEvent>[1]) => {
      streamPosts = streamPosts.then(() =>
        streamClosed ? undefined : runEffect(client.postStreamEvent(run.id, payload).pipe(Effect.ignore)),
      );
    };

    const execResult = yield* Effect.callback<{
      readonly exitCode: number;
      readonly assistantText: string;
      readonly nativeSessionId: string | null;
      readonly stderr: string;
      readonly rateLimited: boolean;
      readonly turnFailed: boolean;
    } | null>((resume) => {
      // Stop the whole process group: SIGTERM first, then SIGKILL if anything is still
      // holding on, so a CLI that ignores SIGTERM (or a child keeping stdout open) cannot
      // keep this job, its lease and its worker slot alive.
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const stopChild = (child: ChildProcess) => {
        const signalGroup = (sig: NodeJS.Signals) => {
          try {
            if (child.pid !== undefined) process.kill(-child.pid, sig);
          } catch {
            child.kill(sig);
          }
        };
        signalGroup("SIGTERM");
        killTimer ??= setTimeout(() => signalGroup("SIGKILL"), AGENT_KILL_GRACE_MS);
      };

      // The lease can be lost while the first stream event posts: never start the CLI then.
      const spawned = spawnUnlessAborted(
        opts?.signal,
        () =>
          spawn(spec.bin, [...spec.args], {
            cwd: workspacePath,
            env: spawnEnv,
            stdio: ["pipe", "pipe", "pipe"],
            // Own process group, so a stop reaches the CLI's children too.
            detached: true,
          }),
        stopChild,
      );
      if (spawned === undefined) {
        resume(Effect.succeed(null));
        return;
      }
      const child = spawned.process;

      // A child that exits before reading its prompt raises EPIPE here; its exit status reports the failure.
      child.stdin.on("error", () => undefined);
      if (spec.stdinText !== undefined) {
        child.stdin.write(spec.stdinText);
      }
      child.stdin.end();

      let buf = "";
      let seq = 0;
      let accumulatedText = "";
      let finalText = "";
      let lastErrorMsg = "";
      let rateLimited = false;
      let turnFailed = false;
      let detectedNativeId: string | null =
        session?.native_session_id && session.native_session_id !== sessionId ? session.native_session_id : null;
      let stderrText = "";

      const flushLine = (rawLine: string) => {
        seq += 1;
        const norm = normalizeProtocolLine(protocol, rawLine, turnId, seq);
        if (norm.nativeSessionId && !detectedNativeId) {
          detectedNativeId = norm.nativeSessionId;
          void runEffect(
            client
              .upsertSession({
                sessionId,
                protocol,
                providerId,
                nativeSessionId: norm.nativeSessionId,
                runId: run.id,
                stageId,
                workspacePath,
                status: "active",
              })
              .pipe(Effect.ignore),
          );
        }
        if (norm.assistantDelta) accumulatedText += norm.assistantDelta;
        if (norm.finalAssistantText) finalText = norm.finalAssistantText;
        if (norm.errorMessage) lastErrorMsg = norm.errorMessage;
        if (norm.rateLimited) rateLimited = true;
        if (norm.turnFailed) turnFailed = true;

        for (const ev of norm.events) {
          postStreamInOrder({
            itemId: ev.itemId,
            sessionId,
            stageId,
            protocol,
            turnIndex: latestMsg.turn_index,
            itemType: ev.itemType,
            status: ev.status,
            title: ev.title,
            detailText: ev.detailText,
            ...(ev.payloadJson ? { payloadJson: ev.payloadJson } : {}),
            ...(ev.appendDelta !== undefined ? { appendDelta: ev.appendDelta } : {}),
            ...(ev.usedTokens !== undefined ? { usedTokens: ev.usedTokens } : {}),
            ...(ev.maxTokens !== undefined ? { maxTokens: ev.maxTokens } : {}),
            ...(ev.cachedTokens !== undefined ? { cachedTokens: ev.cachedTokens } : {}),
            ...(ev.reasoningTokens !== undefined ? { reasoningTokens: ev.reasoningTokens } : {}),
          });
        }
      };

      const decoder = new TextDecoder();
      child.stdout.on("data", (chunk: Uint8Array) => {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          flushLine(line);
        }
      });

      // Keep only the tail of stderr: it is reported as the error message, and a verbose CLI
      // must not grow worker memory or the completion payload without bound.
      const stderrDecoder = new TextDecoder();
      child.stderr.on("data", (chunk: Uint8Array) => {
        stderrText = (stderrText + stderrDecoder.decode(chunk, { stream: true })).slice(-MAX_STDERR_CHARS);
      });

      const timer = setTimeout(() => stopChild(child), 180_000);

      child.on("error", (err) => {
        clearTimeout(timer);
        spawned.release();
        resume(
          Effect.succeed({
            exitCode: 1,
            assistantText: `Failed to start ${spec.bin} (${protocol}): ${err.message}`,
            nativeSessionId: detectedNativeId,
            stderr: err.message,
            rateLimited: false,
            turnFailed: false,
          }),
        );
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        spawned.release();
        if (buf.trim().length > 0) flushLine(buf);
        const text = (
          finalText ||
          accumulatedText ||
          lastErrorMsg ||
          stderrText.trim() ||
          "Agent turn completed with no output."
        ).trim();
        resume(
          Effect.succeed({
            exitCode: code ?? 1,
            assistantText: text,
            nativeSessionId: detectedNativeId,
            stderr: stderrText || lastErrorMsg,
            rateLimited,
            turnFailed,
          }),
        );
      });

      return Effect.sync(() => {
        clearTimeout(timer);
        child.kill("SIGTERM");
      });
    });

    if (execResult === null || opts?.signal?.aborted) return leaseLost();

    // Let the streamed events land before the final message: bounded (well inside the worker's
    // stop grace) and cut short by a lost lease, after which this attempt writes nothing.
    const signal = opts?.signal;
    const leaseLostWhileDraining = signal
      ? new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }))
      : new Promise<void>(() => undefined);
    yield* Effect.promise(() => Promise.race([streamPosts, leaseLostWhileDraining])).pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.ignore,
    );
    streamClosed = true;
    if (signal?.aborted) return leaseLost();

    const durationMs = Date.now() - t0;
    // A CLI can report a usage-limit or error result and still exit 0; that turn did not succeed.
    const ok = execResult.exitCode === 0 && !execResult.rateLimited && !execResult.turnFailed;

    // Mark streaming bubble completed & persist canonical assistant message to agent_messages
    yield* client
      .postStreamEvent(run.id, {
        itemId: `${turnId}_msg`,
        sessionId,
        stageId,
        protocol,
        turnIndex: latestMsg.turn_index,
        itemType: "message_delta",
        status: ok ? "completed" : "failed",
        title: ok ? "Assistant response" : execResult.rateLimited ? "Provider quota limit" : "Agent error",
        detailText: execResult.assistantText,
        appendDelta: false,
        durationMs,
      })
      .pipe(Effect.ignore);

    yield* client
      .postAgentMessage(run.id, {
        sessionId,
        stageId,
        role: "assistant",
        mode: latestMsg.mode === "fork" ? "fork" : "resume",
        contentText: execResult.assistantText,
        metadataJson: JSON.stringify({
          protocol,
          providerId,
          authMode,
          nativeSessionId: execResult.nativeSessionId,
          exitCode: execResult.exitCode,
          rateLimited: execResult.rateLimited,
          durationMs,
        }),
      })
      .pipe(Effect.ignore);

    yield* client
      .upsertSession({
        sessionId,
        protocol,
        providerId,
        nativeSessionId: execResult.nativeSessionId ?? sessionId,
        workspacePath,
        runId: run.id,
        stageId,
        status: ok ? "completed" : "failed",
      })
      .pipe(Effect.ignore);

    return {
      ok,
      stageId,
      stageKind: "agent",
      durationMs,
      providerId,
      costMillicents: 0,
      ...(!ok
        ? {
            errorSignature: execResult.rateLimited
              ? `provider_rate_limit_${providerId}`
              : execResult.exitCode === 0
                ? "agent_error_result"
                : `agent_exit_${execResult.exitCode}`,
            errorMessage: execResult.stderr || execResult.assistantText,
          }
        : {}),
    };
  });
