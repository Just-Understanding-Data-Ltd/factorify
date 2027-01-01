import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PaidCallLimits, paidCallRefusal } from "@factorify/application/control-plane/worker";
import { rateLimitSignature } from "@factorify/media-core";
import {
  boundedTurn,
  type ProviderSetup,
  type TurnFailure,
  type TurnResult,
  type TurnTool,
  type WantedSettings,
  withConversation,
} from "@factorify/provider-core";
import { providerForProtocol } from "@factorify/provider-registry";
import type { StepUsage } from "@factorify/sdk/protocol";
import { Effect, Exit, Result, type Schema } from "effect";
import { makeTurnStream, type RegisteredProtocol, type RegisteredProvider, resolveConversationTarget } from "./agent-turn-stream";
import { conversationTotalOf, placeOf, providerIdOf, saidUpTo, withoutFailedTurns } from "./agent-threads";
import {
  type AgentMessage,
  type AgentSession,
  type ClaimedRun,
  type ControlPlaneClient,
  type Conversations,
  isTransient,
  outcomeRetries,
  patiently,
} from "./client";
import { setupOf } from "./instance-models";
import { programEnvironment } from "./machine-share";
import { thisHost } from "./oauth-driver";
import type { ExecutionOutcome, Spend } from "./runtime-config";

/** How a turn ended for the run, with what the agent answered. */
export interface AgentTurnOutcome extends Omit<ExecutionOutcome, "stageId" | "durationMs"> {
  readonly ok: boolean;
  /** What the agent said, and its place in the session. Only a turn that is `ok` has one. */
  readonly answer?: { readonly text: string; readonly turn: number };
  /** The model that was asked for it. */
  readonly model?: string;
}

/** Holds a folder for each run, which its steps and their agents share; the worker sweeps stale ones. */
export const DEFAULT_AGENT_WORKSPACE_ROOT = join(tmpdir(), "factorify-agent-workspaces");

/** The kind of failure a turn's outcome carries. */
const signatureOf = ({ reason, exitCode }: TurnFailure, providerId: string): string => {
  if (reason === "rate_limited") return rateLimitSignature(providerId);
  if (reason === "signed_out") return "agent_signed_out";
  if (reason === "refused") return "agent_refused";
  if (reason === "timed_out") return "agent_timed_out";
  if (reason === "unsupported") return "agent_setting_unsupported";
  return exitCode ? `agent_exit_${exitCode}` : "agent_error_result";
};

/** One message of a run's conversation for an agent to answer. */
interface AgentTurn {
  readonly run: ClaimedRun;
  readonly client: ControlPlaneClient;
  /** All of the run's, also the turns that failed for now. */
  readonly conversations: Conversations;
  readonly message: AgentMessage;
  /** What the operator wrote before it in the same conversation and has no answer to, oldest first. */
  readonly earlier?: ReadonlyArray<AgentMessage> | undefined;
  /** What the agent is told besides, of an earlier try that was cut off. */
  readonly cutOff?: string | undefined;
  /** The conversation the message belongs to. */
  readonly session: AgentSession | undefined;
  readonly workspacePath: string;
  readonly signal: AbortSignal;
  /** The first wait before the control plane is asked again to store the answer. */
  readonly retryBaseMs: number;
  readonly spendLimits?: PaidCallLimits | undefined;
  /** Told what the turn has cost so far, each time the agent names a price. */
  readonly onSpend?: ((spend: Spend) => void) | undefined;
  /** Told the provider when its key paid for an answer that came without a price. */
  readonly onNoPrice?: ((providerId: string) => void) | undefined;
  /** Told once what the turn used, however it ended and whoever pays. Not of a turn that came to nothing before it used anything. */
  readonly onUsed?: ((usage: StepUsage) => void) | undefined;
  /** The step whose work the turn is. */
  readonly stage: WantedSettings & {
    /** Whether the step has the GPU, so that the agent's own commands need not wait for it. */
    readonly holdsGpu?: boolean | undefined;
    readonly timeoutMs: number;
    readonly model: string | undefined;
    readonly tools?: ReadonlyArray<TurnTool> | undefined;
    readonly answerSchema?: Schema.JsonObject | undefined;
    /** The agent's own record of the conversation is not to be used: it is told what was said. */
    readonly replay?: boolean | undefined;
  };
}

interface PreparedTurn {
  readonly turnId: string;
  readonly sessionId: string;
  readonly stageId: string;
  readonly protocol: RegisteredProtocol;
  readonly providerId: string;
  readonly provider: RegisteredProvider;
  readonly authMode: "api_key" | "oauth";
  readonly isPaid: boolean;
  readonly setup: ProviderSetup;
  readonly modelToUse: string;
  readonly isFork: boolean;
  readonly fullPrompt: string;
  readonly ownNativeId: string | undefined;
  readonly carriesOn: string | undefined;
  readonly conversations: Conversations;
  readonly asked: ReadonlyArray<AgentMessage>;
}

const leaseLostOutcome = (providerId: string, costMillicents = 0): AgentTurnOutcome => ({
  ok: false,
  providerId,
  costMillicents,
  errorSignature: "lease_lost",
  errorMessage: "Agent turn stopped: this attempt no longer holds the run's lease",
});

const buildFullPrompt = (asked: ReadonlyArray<AgentMessage>, cutOff: string | undefined): string =>
  asked
    .flatMap(({ content_text, attachments_json }) => [
      content_text.trim(),
      attachments_json && attachments_json !== "[]" ? `Attached media metadata: ${attachments_json}` : "",
    ])
    .concat(cutOff ?? "")
    .filter(Boolean)
    .join("\n\n");

/** Resolve provider, credentials, spend limits, prompt and conversation target before invoking the agent. */
const prepareTurn = (turn: AgentTurn): Effect.Effect<PreparedTurn | AgentTurnOutcome> =>
  Effect.gen(function* () {
    const { run, client, message: latestMsg, session, workspacePath, signal, stage } = turn;
    const conversations = withoutFailedTurns(turn.conversations);
    const sessionId = latestMsg.session_id;
    const stageId = latestMsg.stage_id || run.current_stage || "build";
    const requestedProtocol = session?.protocol ?? "claude-agent-rpc";
    const provider = providerForProtocol(requestedProtocol);
    if (provider === undefined) {
      return {
        ok: false,
        errorSignature: "unknown_agent_protocol",
        errorMessage: `This worker has no agent for the protocol "${requestedProtocol}"`,
      };
    }
    const { protocol } = provider.info;
    const providerId = providerIdOf(session) ?? provider.info.id;
    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    mkdirSync(workspacePath, { recursive: true });

    const resolved = yield* patiently(client.resolveProviderCredential(providerId)).pipe(Effect.result);
    if (resolved._tag === "Failure") {
      return {
        ok: false,
        providerId,
        errorSignature: "agent_not_configured",
        errorMessage: `Could not read the settings of provider "${providerId}": ${resolved.failure.message}`,
        ...(isTransient(resolved.failure) ? { retryable: true } : {}),
      };
    }
    if (signal.aborted) return leaseLostOutcome(providerId);

    const cred = resolved.success;
    const authMode = cred.authMode === "api_key" && cred.apiKey ? "api_key" : "oauth";
    const setup = setupOf(cred);
    const isPaid = provider.signIn === undefined || authMode === "api_key";
    const refusal = isPaid ? paidCallRefusal(turn.spendLimits, { providerId, estimatedMillicents: 1 }) : undefined;
    const missing = provider.missingSetup(setup);
    if (refusal !== undefined || missing !== undefined) {
      return {
        ok: false,
        providerId,
        ...(refusal ?? {
          errorSignature: "agent_not_configured",
          errorMessage: `Provider "${providerId}" cannot run: ${missing}. Check its settings, and that this worker may read them`,
        }),
      };
    }

    const asked = [...(turn.earlier ?? []), latestMsg];
    const isFork = asked.some(({ mode }) => mode === "fork");
    const defaultModel = cred.defaultModel && cred.defaultModel.trim().length > 0 ? cred.defaultModel.trim() : undefined;
    const modelToUse = stage.model ?? defaultModel ?? provider.info.defaultModel;
    const target = resolveConversationTarget({
      session,
      sessionId,
      conversations,
      provider,
      isFork,
      replay: stage.replay === true,
    });
    return {
      turnId,
      sessionId,
      stageId,
      protocol,
      providerId,
      provider,
      authMode,
      isPaid,
      setup,
      modelToUse,
      isFork,
      fullPrompt: buildFullPrompt(asked, turn.cutOff),
      ownNativeId: target._tag === "resume" ? target.nativeId : undefined,
      carriesOn: target._tag === "fresh" ? undefined : target.nativeId,
      conversations,
      asked,
    };
  });

const finalTitleOf = (ok: boolean, rateLimited: boolean): string => {
  if (ok) return "Assistant response";
  return rateLimited ? "Provider quota limit" : "Agent error";
};

/** Persist the final stream item, assistant message, and session status, returning the turn outcome. */
const finalizeTurn = (
  turn: AgentTurn,
  prepared: PreparedTurn,
  stream: ReturnType<typeof makeTurnStream>,
  ended: Result.Result<TurnResult, TurnFailure>,
  startedAtMs: number,
): Effect.Effect<AgentTurnOutcome> =>
  Effect.gen(function* () {
    const { run, client, message: latestMsg, workspacePath } = turn;
    const { turnId, sessionId, stageId, protocol, providerId, authMode, isPaid, modelToUse, isFork, ownNativeId } = prepared;
    const { attempts: attempt } = run;
    const place = { attempt, sessionId, stageId, protocol, turnIndex: latestMsg.turn_index };
    const answerItem = { ...place, itemId: `${turnId}_msg`, itemType: "message_delta" } as const;
    const conversationOf = { attempt, sessionId, protocol, providerId, workspacePath, runId: run.id, stageId };

    const durationMs = Date.now() - startedAtMs;
    const ok = ended._tag === "Success";
    const failure = ok ? undefined : ended.failure;
    const answer = ok ? ended.success.text : (ended.failure.said ?? (stream.answer() || ended.failure.message));
    const rateLimited = failure?.reason === "rate_limited";
    const facts = stream.facts();
    if (ok && authMode === "api_key" && facts.costMillicents === undefined) turn.onNoPrice?.(providerId);
    const isPaidFor = isPaid && (stream.didSomething() || failure?.reason !== "failed" || (facts.costMillicents ?? 0) > 0);
    const retryable = rateLimited || (failure?.retryable === true && !isPaidFor);
    const nativeSessionId = (stream.startedAnew() ? undefined : ownNativeId) ?? facts.nativeSessionId ?? null;

    yield* client
      .postStreamEvent(run.id, {
        ...answerItem,
        status: ok ? "completed" : "failed",
        title: finalTitleOf(ok, rateLimited),
        detailText: answer,
        appendDelta: false,
        durationMs,
      })
      .pipe(Effect.ignore);

    const answered = client.postAgentMessage(run.id, {
      attempt,
      sessionId,
      stageId,
      role: "assistant",
      mode: isFork ? "fork" : "resume",
      contentText: answer,
      metadataJson: JSON.stringify({
        protocol,
        providerId,
        authMode,
        nativeSessionId,
        rateLimited,
        failedForNow: retryable,
        durationMs,
        place: placeOf(workspacePath),
        conversationTotal: facts.conversationTotal,
      }),
    });
    const stored = yield* patiently(answered, outcomeRetries(turn.retryBaseMs)).pipe(Effect.result);
    const kept = ok && stored._tag === "Success";

    yield* client
      .upsertSession({ ...conversationOf, nativeSessionId: nativeSessionId ?? sessionId, status: kept ? "completed" : "failed" })
      .pipe(Effect.ignore);

    const costMillicents = stream.costSoFar();
    if (ok && stored._tag === "Failure") {
      if (stored.failure.status === 409) return leaseLostOutcome(providerId, costMillicents);
      return {
        ok: false,
        providerId,
        costMillicents,
        errorSignature: "agent_session_unavailable",
        errorMessage: `Could not store the agent's answer: ${stored.failure.message}`,
        ...(isTransient(stored.failure) ? { retryable: true } : {}),
      };
    }

    return {
      ok,
      providerId,
      costMillicents,
      model: modelToUse,
      ...(kept ? { answer: { text: answer, turn: stored.success } } : {}),
      ...(failure ? { errorSignature: signatureOf(failure, providerId), errorMessage: failure.message, ...(retryable ? { retryable } : {}) } : {}),
    };
  });

/**
 * Give a message to its session's agent (its own login, or a key the operator configured), stream
 * normalized T3 items live back to the control plane, and persist the final assistant reply.
 */
export const runAgentTurn = (turn: AgentTurn): Effect.Effect<AgentTurnOutcome> =>
  Effect.gen(function* () {
    const startedAtMs = Date.now();
    const prepared = yield* prepareTurn(turn);
    if ("ok" in prepared) return prepared;

    const { run, client, message: latestMsg, workspacePath, signal, stage } = turn;
    const { turnId, sessionId, stageId, protocol, providerId, provider, authMode, isPaid, setup, modelToUse, fullPrompt, ownNativeId, carriesOn, conversations, asked } = prepared;
    const place = { attempt: run.attempts, sessionId, stageId, protocol, turnIndex: latestMsg.turn_index };
    const answerItem = { ...place, itemId: `${turnId}_msg`, itemType: "message_delta" } as const;
    const conversationOf = { attempt: run.attempts, sessionId, protocol, providerId, workspacePath, runId: run.id, stageId };

    yield* client
      .postStreamEvent(run.id, { ...answerItem, status: "inProgress", title: "Assistant response", detailText: "" })
      .pipe(Effect.ignore);

    const services = yield* Effect.context<never>();
    const stream = makeTurnStream({
      runId: run.id,
      providerId,
      modelToUse,
      authMode,
      isPaid,
      ownNativeId,
      place,
      conversationOf,
      signal,
      startedAtMs,
      client,
      runEffect: Effect.runPromiseWith(services),
      onSpend: turn.onSpend,
      onUsed: turn.onUsed,
    });

    const said = saidUpTo(conversations, sessionId, (asked[0] ?? latestMsg).turn_index - 1);
    const ask = (nativeId: string | undefined) => {
      const conversation =
        nativeId !== undefined && provider.capabilities.resume
          ? { nativeSessionId: nativeId, fork: ownNativeId === undefined, total: conversationTotalOf(turn.conversations, nativeId) }
          : undefined;
      return provider.runTurn({
        turnId,
        model: modelToUse,
        reasoning: stage.reasoning,
        options: stage.options,
        tools: stage.tools,
        answerSchema: stage.answerSchema,
        prompt: conversation === undefined && provider.capabilities.resume ? withConversation(said, fullPrompt) : fullPrompt,
        ...(conversation ? { conversation } : {}),
        history: said,
        workspacePath,
        setup,
        host: { ...thisHost(), env: programEnvironment(stage.holdsGpu === true) },
        onOutput: stream.addOutput,
      });
    };

    const ended = yield* boundedTurn(
      ask(carriesOn).pipe(
        Effect.catch((failure) => {
          if (!stream.canRetryFresh(carriesOn, failure)) return Effect.fail(failure);
          stream.resetForFreshRetry();
          return ask(undefined);
        }),
      ),
      { timeoutMs: stage.timeoutMs, signal },
    ).pipe(Effect.onExit((exit) => Effect.sync(() => stream.tellUsed(Exit.isSuccess(exit)))), Effect.result);

    if (signal.aborted) return leaseLostOutcome(providerId, stream.costSoFar());
    yield* stream.finishAndDrain(answerItem.itemId, ended._tag === "Success");
    if (signal.aborted) return leaseLostOutcome(providerId, stream.costSoFar());

    return yield* finalizeTurn(turn, prepared, stream, ended, startedAtMs);
  });
