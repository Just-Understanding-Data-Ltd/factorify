import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PaidCallLimits, paidCallRefusal } from "@factorify/application/control-plane/worker";
import { rateLimitSignature } from "@factorify/media-core";
import { boundedTurn, makeTurnLog, type NormalizedStreamEvent, type TurnFailure, type TurnOutput, type TurnTool, untilAborted, type WantedSettings, withConversation } from "@factorify/provider-core";
import { tokensInAll } from "@factorify/provider-core/model";
import { providerForProtocol } from "@factorify/provider-registry";
import type { StepUsage } from "@factorify/sdk/protocol";
import { Duration, Effect, Exit, type Schema } from "effect";
import { conversationTotalOf, placeOf, providerIdOf, saidUpTo, withoutFailedTurns } from "./agent-threads";
import { type AgentMessage, type AgentSession, type ClaimedRun, type ControlPlaneClient, type Conversations, isTransient, outcomeRetries, patiently } from "./client";
import type { ExecutionOutcome, Spend } from "./runtime-config";
import { setupOf } from "./instance-models";
import { programEnvironment } from "./machine-share";
import { thisHost } from "./oauth-driver";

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

/** How something ends that the agent began and never said the end of: nothing goes on after its turn. What is left out stays. */
const endOf = ({ itemId, itemType, detailText }: NormalizedStreamEvent, turnEndedWell: boolean) =>
  turnEndedWell || itemType === "reasoning"
    ? ({ itemId, itemType, status: "completed" } as const)
    : ({ itemId, itemType, status: "failed", detailText: `${detailText ? "\n\n" : ""}Cut short: the turn ended first.`, appendDelta: true } as const);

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

/**
 * Give a message to its session's agent (its own login, or a key the operator configured), stream
 * normalized T3 items live back to the control plane, and persist the final assistant reply.
 */
export const runAgentTurn = (turn: AgentTurn): Effect.Effect<AgentTurnOutcome> =>
  Effect.gen(function* () {
    const { run, client, message: latestMsg, session, workspacePath, signal, stage } = turn;
    const conversations = withoutFailedTurns(turn.conversations);
    const t0 = Date.now();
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
      // It may have a key, a home or an address of its own. Run without them, it would be another account.
      return {
        ok: false,
        providerId,
        errorSignature: "agent_not_configured",
        errorMessage: `Could not read the settings of provider "${providerId}": ${resolved.failure.message}`,
        ...(isTransient(resolved.failure) ? { retryable: true } : {}),
      };
    }
    const cred = resolved.success;
    const authMode = cred.authMode === "api_key" && cred.apiKey ? "api_key" : "oauth";

    const asked = [...(turn.earlier ?? []), latestMsg];
    const isFork = asked.some(({ mode }) => mode === "fork");
    const fullPrompt = asked
      .flatMap(({ content_text, attachments_json }) => [
        content_text.trim(),
        attachments_json && attachments_json !== "[]" ? `Attached media metadata: ${attachments_json}` : "",
      ])
      .concat(turn.cutOff ?? "")
      .filter(Boolean)
      .join("\n\n");

    const modelToUse =
      stage.model ??
      (cred.defaultModel && cred.defaultModel.trim().length > 0 ? cred.defaultModel.trim() : undefined) ??
      provider.info.defaultModel;

    // A turn resumes its own session's native conversation. A fork session has none until its
    // first turn runs, so that turn forks the parent's native conversation (same protocol).
    // An agent that cannot fork a conversation always starts a fork turn fresh.
    const ownNativeId =
      session?.native_session_id && session.native_session_id !== sessionId ? session.native_session_id : undefined;
    const parentSession =
      provider.capabilities.fork && isFork && ownNativeId === undefined && session?.parent_session_id
        ? conversations.sessions.find((s) => s.session_id === session.parent_session_id && providerForProtocol(s.protocol) === provider)
        : undefined;
    // A native fork copies the parent's whole conversation, so it is used only when the fork
    // point is the parent's latest turn; forking from an earlier turn starts fresh.
    const parentTipTurn = parentSession
      ? Math.max(0, ...conversations.messages.filter((m) => m.session_id === parentSession.session_id).map((m) => m.turn_index))
      : 0;
    const forksAtParentTip =
      session?.forked_from_turn === undefined || session.forked_from_turn === null || session.forked_from_turn >= parentTipTurn;
    const parentNativeId =
      forksAtParentTip && parentSession?.native_session_id && parentSession.native_session_id !== parentSession.session_id
        ? parentSession.native_session_id
        : undefined;
    const carriesOn = stage.replay ? undefined : (ownNativeId ?? parentNativeId);

    // Once the lease is lost (abort), this attempt no longer owns the run: start nothing and
    // write nothing to its transcript, which the new attempt is now working on.
    const leaseLost = (costMillicents = 0): AgentTurnOutcome => ({
      ok: false,
      providerId,
      costMillicents,
      errorSignature: "lease_lost",
      errorMessage: "Agent turn stopped: this attempt no longer holds the run's lease",
    });
    if (signal.aborted) return leaseLost();

    const setup = setupOf(cred);
    // A key is billed per use. What the turn will cost is not known beforehand, so the least it can
    // cost is checked: a provider that is not allowed, or a run already at its cap, stops here.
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

    const { attempts: attempt } = run;
    const place = { attempt, sessionId, stageId, protocol, turnIndex: latestMsg.turn_index };
    const answerItem = { ...place, itemId: `${turnId}_msg`, itemType: "message_delta" } as const;
    const conversationOf = { attempt, sessionId, protocol, providerId, workspacePath, runId: run.id, stageId };
    // Shown at once, before the agent says anything.
    yield* client
      .postStreamEvent(run.id, {
        ...answerItem,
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
        streamClosed || signal.aborted ? undefined : runEffect(client.postStreamEvent(run.id, payload).pipe(Effect.ignore)),
      );
    };

    let reportedNativeId = false;
    let didSomething = false;
    /** The agent no longer had the conversation, so it was told of it in a new one. */
    let startedAnew = false;
    const onOutput = (output: TurnOutput) => {
      const isPriced = output.costMillicents !== undefined || output.addedCostMillicents !== undefined;
      if (isPriced) turn.onSpend?.({ costMillicents: costSoFar(), providerId });
      didSomething ||= output.events.some(({ itemType, status }) => itemType !== "token_usage" && status !== "failed");
      if (output.nativeSessionId && (ownNativeId === undefined || startedAnew) && !reportedNativeId) {
        reportedNativeId = true;
        void runEffect(
          client
            .upsertSession({
              ...conversationOf,
              nativeSessionId: output.nativeSessionId,
              status: "active",
            })
            .pipe(Effect.ignore),
        );
      }
      for (const { payloadJson, ...event } of output.events) {
        postStreamInOrder({ ...event, ...(payloadJson ? { payloadJson } : {}), ...place });
      }
    };

    let log = makeTurnLog(onOutput);
    /** An agent also prices the turns its own sign-in pays for, and nobody is billed for those. */
    const costSoFar = () => (isPaid ? (log.facts().costMillicents ?? 0) : 0);
    /** The one place where the price of a turn that nobody is billed for is told. */
    const tellUsed = (ok: boolean): void => {
      const { model = modelToUse, tokens, costMillicents: listPriceMillicents } = log.facts();
      if (!ok && !didSomething && !listPriceMillicents && (tokens === undefined || tokensInAll(tokens) === 0)) return;
      turn.onUsed?.({
        providerId,
        model,
        authMode: isPaid && authMode !== "api_key" ? "none" : authMode,
        ok,
        ...(listPriceMillicents === undefined ? {} : { listPriceMillicents }),
        ...(tokens ? { tokens } : {}),
        durationMs: Date.now() - t0,
      });
    };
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
        // One that keeps its own conversations does not read `history`.
        prompt: conversation === undefined && provider.capabilities.resume ? withConversation(said, fullPrompt) : fullPrompt,
        ...(conversation ? { conversation } : {}),
        history: said,
        workspacePath,
        setup,
        host: { ...thisHost(), env: programEnvironment(stage.holdsGpu === true) },
        onOutput: (output) => log.add(output),
      });
    };
    const ended = yield* boundedTurn(
      ask(carriesOn).pipe(
        Effect.catch((failure) => {
          // An agent also removes old conversations itself, and then stops before it does anything.
          const isGone = carriesOn !== undefined && !didSomething && !failure.costMillicents && !log.facts().costMillicents;
          if (!isGone || (failure.reason !== "crashed" && failure.reason !== "failed")) return Effect.fail(failure);
          startedAnew = true;
          reportedNativeId = false;
          log = makeTurnLog(onOutput);
          return ask(undefined);
        }),
      ),
      { timeoutMs: stage.timeoutMs, signal },
    ).pipe(Effect.onExit((exit) => Effect.sync(() => tellUsed(Exit.isSuccess(exit)))), Effect.result);

    if (signal.aborted) return leaseLost(costSoFar());

    for (const begun of log.unfinished()) {
      if (begun.itemId !== answerItem.itemId) postStreamInOrder({ ...endOf(begun, ended._tag === "Success"), ...place });
    }
    // Let the streamed events land before the final message: bounded (well inside the worker's
    // stop grace) and cut short by a lost lease, after which this attempt writes nothing.
    yield* Effect.promise(() => streamPosts).pipe(Effect.raceFirst(untilAborted(signal)), Effect.timeout(Duration.seconds(5)), Effect.ignore);
    streamClosed = true;
    if (signal.aborted) return leaseLost(costSoFar());

    const durationMs = Date.now() - t0;
    const ok = ended._tag === "Success";
    const failure = ok ? undefined : ended.failure;
    // A turn that ran out of time leaves what it had said by then.
    const answer = ok ? ended.success.text : (ended.failure.said ?? (log.answer() || ended.failure.message));
    const rateLimited = failure?.reason === "rate_limited";
    const facts = log.facts();
    // Most agents name a price at the end, so a turn that was cut short does not tell whether this one does.
    if (ok && authMode === "api_key" && facts.costMillicents === undefined) turn.onNoPrice?.(providerId);
    // What a key has paid for is not bought twice. A program that crashed or was too slow may have asked its service before it said anything.
    const isPaidFor = isPaid && (didSomething || failure?.reason !== "failed" || (facts.costMillicents ?? 0) > 0);
    const retryable = rateLimited || (failure?.retryable === true && !isPaidFor);
    const nativeSessionId = (startedAnew ? undefined : ownNativeId) ?? facts.nativeSessionId ?? null;

    yield* client
      .postStreamEvent(run.id, {
        ...answerItem,
        status: ok ? "completed" : "failed",
        title: ok ? "Assistant response" : rateLimited ? "Provider quota limit" : "Agent error",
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
    // A later step may carry on from this answer, so it is tried for as long as the step's outcome is.
    const stored = yield* patiently(answered, outcomeRetries(turn.retryBaseMs)).pipe(Effect.result);
    const kept = ok && stored._tag === "Success";

    yield* client
      .upsertSession({
        ...conversationOf,
        nativeSessionId: nativeSessionId ?? sessionId,
        status: kept ? "completed" : "failed",
      })
      .pipe(Effect.ignore);

    const costMillicents = costSoFar();
    if (ok && stored._tag === "Failure") {
      if (stored.failure.status === 409) return leaseLost(costMillicents);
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
