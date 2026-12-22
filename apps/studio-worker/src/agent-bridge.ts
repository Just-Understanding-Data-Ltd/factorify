import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_KILL_GRACE_MS,
  type AgentProcess,
  agentProcess,
  agentWorkspacePath,
  type ChatMessage,
  type ClaimSpendLimits,
  type CliAgentProvider,
  findAgentProvider,
  type NormalizedLineOutput,
  paidCallRefusal,
  pendingOperatorTurn,
  readAgentLine,
  runChatTurn,
  spawnUnlessAborted,
} from "@tx-agent-kit/application/control-plane/worker";
import { Duration, Effect } from "effect";
import type { AgentSession, AgentThread, ClaimedRun, ControlPlaneClient, ProviderCredential } from "./client";
import type { ExecutionOutcome } from "./executors";

/** Where agents keep their settings and sessions when they must not touch the user's own home. */
const ISOLATED_HOME = join(tmpdir(), "factorify-harness-home");
const TURN_TIMEOUT_MS = 180_000;

/** How a turn ended, whether a CLI or an HTTP service ran it. */
interface TurnEnd {
  readonly ok: boolean;
  readonly assistantText: string;
  readonly nativeSessionId: string | null;
  readonly rateLimited: boolean;
  /** For a failure: which kind, and what the agent said about it. */
  readonly errorSignature: string;
  readonly errorMessage: string;
}

const MAX_STDERR_CHARS = 4000;

/** Default parent folder for per-attempt agent workspaces; the worker sweeps stale ones. */
export const DEFAULT_AGENT_WORKSPACE_ROOT = join(tmpdir(), "factorify-agent-workspaces");

/**
 * Run one CLI turn, passing each line of its output on as it arrives. Null when the attempt was
 * aborted before the CLI could start.
 */
const runCliTurn = (turn: {
  readonly provider: CliAgentProvider;
  readonly process: AgentProcess;
  readonly workspacePath: string;
  readonly turnId: string;
  readonly signal: AbortSignal | undefined;
  readonly onOutput: (output: NormalizedLineOutput) => void;
}): Effect.Effect<TurnEnd | null> =>
  Effect.callback<TurnEnd | null>((resume) => {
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
      turn.signal,
      () =>
        spawn(turn.process.bin, [...turn.process.args], {
          cwd: turn.workspacePath,
          env: turn.process.env,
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
    if (turn.process.stdinText !== undefined) child.stdin.write(turn.process.stdinText);
    child.stdin.end();

    let buf = "";
    let seq = 0;
    let accumulatedText = "";
    let finalText = "";
    let lastErrorMsg = "";
    let rateLimited = false;
    let turnFailed = false;
    let nativeSessionId: string | null = null;
    let stderrText = "";

    const readLine = (line: string) => {
      seq += 1;
      const output = readAgentLine(turn.provider, line, turn.turnId, seq);
      nativeSessionId ??= output.nativeSessionId ?? null;
      if (output.assistantDelta) accumulatedText += output.assistantDelta;
      if (output.finalAssistantText) finalText = output.finalAssistantText;
      if (output.errorMessage) lastErrorMsg = output.errorMessage;
      if (output.rateLimited) rateLimited = true;
      if (output.turnFailed) turnFailed = true;
      turn.onOutput(output);
    };

    const decoder = new TextDecoder();
    child.stdout.on("data", (chunk: Uint8Array) => {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) readLine(line);
    });

    // Keep only the tail of stderr: it is reported as the error message, and a verbose CLI
    // must not grow worker memory or the completion payload without bound.
    const stderrDecoder = new TextDecoder();
    child.stderr.on("data", (chunk: Uint8Array) => {
      stderrText = (stderrText + stderrDecoder.decode(chunk, { stream: true })).slice(-MAX_STDERR_CHARS);
    });

    const timer = setTimeout(() => stopChild(child), TURN_TIMEOUT_MS);

    child.on("error", (err) => {
      clearTimeout(timer);
      spawned.release();
      resume(
        Effect.succeed({
          ok: false,
          assistantText: `Failed to start ${turn.process.bin} (${turn.provider.displayName}): ${err.message}`,
          nativeSessionId,
          rateLimited: false,
          errorSignature: "agent_exit_1",
          errorMessage: err.message,
        }),
      );
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      spawned.release();
      if (buf.trim().length > 0) readLine(buf);
      const exitCode = code ?? 1;
      const assistantText = (
        finalText ||
        accumulatedText ||
        lastErrorMsg ||
        stderrText.trim() ||
        "Agent turn completed with no output."
      ).trim();
      resume(
        Effect.succeed({
          // A CLI can report a usage-limit or error result and still exit 0; that turn did not succeed.
          ok: exitCode === 0 && !rateLimited && !turnFailed,
          assistantText,
          nativeSessionId,
          rateLimited,
          errorSignature: exitCode === 0 ? "agent_error_result" : `agent_exit_${exitCode}`,
          errorMessage: stderrText || lastErrorMsg || assistantText,
        }),
      );
    });

    return Effect.sync(() => {
      clearTimeout(timer);
      child.kill("SIGTERM");
    });
  });

/**
 * What a session's conversation held before its pending turn, for an agent that keeps none itself.
 * A fork starts from its parent's conversation up to the turn it was forked at.
 */
const earlierMessages = (
  thread: AgentThread,
  session: AgentSession | undefined,
  sessionId: string,
): ReadonlyArray<ChatMessage> => {
  const turnsOf = (id: string, upTo = Number.POSITIVE_INFINITY): ReadonlyArray<ChatMessage> =>
    thread.flatMap(({ session_id, role, content_text: content, turn_index }) =>
      session_id === id && turn_index <= upTo && (role === "user" || role === "assistant") && content.trim() ? [{ role, content }] : [],
    );
  const parentId = session?.parent_session_id;
  return [...(parentId ? turnsOf(parentId, session.forked_from_turn ?? undefined) : []), ...turnsOf(sessionId).slice(0, -1)];
};

/**
 * Inspect a claimed run to see if it was queued/resumed by an operator sending a chat turn
 * in the T3-style Agent Thread drawer. If the latest message in agentThread is a pending
 * operator turn (text or attachments), run it on the session's agent (its own login, or a key the
 * operator configured), stream normalized T3 items live back to the control plane, and persist the
 * final assistant reply.
 */
export const tryExecutePendingAgentTurn = (
  run: ClaimedRun,
  client: ControlPlaneClient,
  opts?: { readonly workspacePath?: string; readonly signal?: AbortSignal; readonly spendLimits?: ClaimSpendLimits },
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
    const sessionId = latestMsg.session_id;
    const stageId = latestMsg.stage_id || run.current_stage || "build";
    const requestedProtocol = session?.protocol ?? "claude-agent-rpc";
    const provider = findAgentProvider(requestedProtocol);
    if (provider === undefined) {
      return {
        ok: false,
        stageId,
        stageKind: "agent",
        durationMs: 0,
        errorSignature: "unknown_agent_protocol",
        errorMessage: `This worker has no agent for the protocol "${requestedProtocol}"`,
      };
    }
    const { protocol } = provider;
    const providerId = session?.provider_id && session.provider_id !== "agent-bridge" ? session.provider_id : provider.providerId;
    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    mkdirSync(workspacePath, { recursive: true });

    // Resolve optional user-configured BYOK API key from the separate encrypted credentials store
    const cred = yield* client
      .resolveProviderCredential(providerId)
      .pipe(Effect.orElseSucceed((): ProviderCredential => ({ providerId, authMode: "oauth" })));
    const authMode = cred.authMode === "api_key" && cred.apiKey ? "api_key" : "oauth";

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
      provider.defaultModel;

    // A turn resumes its own session's native conversation. A fork session has none until its
    // first turn runs, so that turn forks the parent's native conversation (same protocol).
    // agy cannot fork a conversation, so its fork turns always start fresh.
    const ownNativeId =
      session?.native_session_id && session.native_session_id !== sessionId ? session.native_session_id : undefined;
    const parentSession =
      latestMsg.mode === "fork" && ownNativeId === undefined && session?.parent_session_id
        ? hierarchy.sessions.find((s) => s.session_id === session.parent_session_id && s.protocol === protocol)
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

    // A key is billed per use. What the turn will cost is not known beforehand, so the least it can
    // cost is checked: a provider that is not allowed, or a run already at its cap, stops here.
    const refusal =
      provider.kind === "http" || authMode === "api_key"
        ? paidCallRefusal(opts?.spendLimits, { providerId, estimatedMillicents: 1 })
        : undefined;
    // Without an address or a key there is nowhere this conversation was meant to go.
    const unconfigured = provider.kind === "http" && !cred.baseUrl && authMode !== "api_key";
    if (refusal !== undefined || unconfigured) {
      return {
        ok: false,
        stageId,
        stageKind: "agent",
        durationMs: Date.now() - t0,
        providerId,
        ...(refusal ?? {
          errorSignature: "agent_not_configured",
          errorMessage: `Provider "${providerId}" has no base URL or API key, or this worker could not read them`,
        }),
      };
    }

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

    let reportedNativeId = false;
    const onOutput = (output: NormalizedLineOutput) => {
      if (output.nativeSessionId && ownNativeId === undefined && !reportedNativeId) {
        reportedNativeId = true;
        void runEffect(
          client
            .upsertSession({
              sessionId,
              protocol,
              providerId,
              nativeSessionId: output.nativeSessionId,
              runId: run.id,
              stageId,
              workspacePath,
              status: "active",
            })
            .pipe(Effect.ignore),
        );
      }
      for (const { payloadJson, ...event } of output.events) {
        postStreamInOrder({ ...event, ...(payloadJson ? { payloadJson } : {}), sessionId, stageId, protocol, turnIndex: latestMsg.turn_index });
      }
    };

    const setup = {
      ...(authMode === "api_key" ? { apiKey: cred.apiKey } : {}),
      baseUrl: cred.baseUrl,
      homePath: cred.homePath,
      binaryPath: cred.binaryPath,
    };
    const execResult: TurnEnd | null =
      provider.kind === "cli"
        ? yield* runCliTurn({
            provider,
            process: agentProcess(
              provider,
              { ...setup, isolatedHome: provider.isolateHome?.(homedir(), ISOLATED_HOME) },
              {
                model: modelToUse,
                prompt: fullPrompt,
                nativeSessionId: resumeFromNativeId,
                fork: ownNativeId === undefined && parentNativeId !== undefined,
              },
              process.env,
            ),
            workspacePath,
            turnId,
            signal: opts?.signal,
            onOutput,
          })
        : yield* runChatTurn({
            turnId,
            model: modelToUse,
            messages: [...earlierMessages(hierarchy.agentThread, session, sessionId), { role: "user", content: fullPrompt }],
            baseUrl: setup.baseUrl,
            apiKey: setup.apiKey,
            signal: opts?.signal
              ? AbortSignal.any([opts.signal, AbortSignal.timeout(TURN_TIMEOUT_MS)])
              : AbortSignal.timeout(TURN_TIMEOUT_MS),
            onOutput,
          }).pipe(
            Effect.map(({ ok, text, rateLimited }) => ({
              ok,
              assistantText: text,
              nativeSessionId: null,
              rateLimited,
              errorSignature: "agent_error_result",
              errorMessage: text,
            })),
          );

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
    const { ok } = execResult;
    const nativeSessionId = ownNativeId ?? execResult.nativeSessionId;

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
          nativeSessionId,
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
        nativeSessionId: nativeSessionId ?? sessionId,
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
            errorSignature: execResult.rateLimited ? `provider_rate_limit_${providerId}` : execResult.errorSignature,
            errorMessage: execResult.errorMessage,
          }
        : {}),
    };
  });
