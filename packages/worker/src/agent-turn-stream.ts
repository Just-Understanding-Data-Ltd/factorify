/**
 * Ordered stream emitter and conversation target planner for agent turns.
 *
 * Keeps stream ordering, fresh-session retry state, and native resume/fork
 * resolution in explicit state machines instead of loose mutable flags in agent-bridge.ts.
 */
import {
  makeTurnLog,
  type NormalizedStreamEvent,
  type TurnFailure,
  type TurnOutput,
  untilAborted,
} from "@factorify/provider-core";
import { tokensInAll } from "@factorify/provider-core/model";
import { providerForProtocol } from "@factorify/provider-registry";
import type { StepUsage } from "@factorify/sdk/protocol";
import { Duration, Effect } from "effect";
import type { AgentSession, ControlPlaneClient, Conversations } from "./client";
import type { Spend } from "./runtime-config";

export type RegisteredProvider = NonNullable<ReturnType<typeof providerForProtocol>>;
export type RegisteredProtocol = RegisteredProvider["info"]["protocol"];

/** Whether a turn starts fresh, resumes its own native session, or forks a parent's native session. */
export type ConversationTarget =
  | { readonly _tag: "fresh" }
  | { readonly _tag: "resume"; readonly nativeId: string }
  | { readonly _tag: "fork"; readonly nativeId: string };

/** Resolve whether the provider can resume or fork a native session, or must start fresh. */
export const resolveConversationTarget = (input: {
  readonly session: AgentSession | undefined;
  readonly sessionId: string;
  readonly conversations: Conversations;
  readonly provider: RegisteredProvider;
  readonly isFork: boolean;
  readonly replay: boolean;
}): ConversationTarget => {
  const { session, sessionId, conversations, provider, isFork, replay } = input;
  if (replay) return { _tag: "fresh" };

  const ownNativeId =
    session?.native_session_id && session.native_session_id !== sessionId ? session.native_session_id : undefined;
  if (ownNativeId !== undefined) return { _tag: "resume", nativeId: ownNativeId };

  if (!provider.capabilities.fork || !isFork || !session?.parent_session_id) return { _tag: "fresh" };
  const parentSession = conversations.sessions.find(
    (candidate) => candidate.session_id === session.parent_session_id && providerForProtocol(candidate.protocol) === provider,
  );
  if (!parentSession?.native_session_id || parentSession.native_session_id === parentSession.session_id) {
    return { _tag: "fresh" };
  }
  const parentTipTurn = Math.max(
    0,
    ...conversations.messages.filter((msg) => msg.session_id === parentSession.session_id).map((msg) => msg.turn_index),
  );
  const forksAtParentTip =
    session.forked_from_turn === undefined || session.forked_from_turn === null || session.forked_from_turn >= parentTipTurn;
  return forksAtParentTip ? { _tag: "fork", nativeId: parentSession.native_session_id } : { _tag: "fresh" };
};

/** How something ends that the agent began and never said the end of. */
const endOfStreamItem = ({ itemId, itemType, detailText }: NormalizedStreamEvent, turnEndedWell: boolean) => {
  if (turnEndedWell || itemType === "reasoning") return { itemId, itemType, status: "completed" } as const;
  const prefix = detailText ? "\n\n" : "";
  return {
    itemId,
    itemType,
    status: "failed",
    detailText: `${prefix}Cut short: the turn ended first.`,
    appendDelta: true,
  } as const;
};

export interface TurnStreamOptions {
  readonly runId: string;
  readonly providerId: string;
  readonly modelToUse: string;
  readonly authMode: "api_key" | "oauth";
  readonly isPaid: boolean;
  readonly ownNativeId: string | undefined;
  readonly place: {
    readonly attempt: number;
    readonly sessionId: string;
    readonly stageId: string;
    readonly protocol: RegisteredProtocol;
    readonly turnIndex: number;
  };
  readonly conversationOf: {
    readonly attempt: number;
    readonly sessionId: string;
    readonly protocol: RegisteredProtocol;
    readonly providerId: string;
    readonly workspacePath: string;
    readonly runId: string;
    readonly stageId: string;
  };
  readonly signal: AbortSignal;
  readonly startedAtMs: number;
  readonly client: Pick<ControlPlaneClient, "postStreamEvent" | "upsertSession">;
  readonly runEffect: (effect: Effect.Effect<void>) => Promise<void>;
  readonly onSpend?: ((spend: Spend) => void) | undefined;
  readonly onUsed?: ((usage: StepUsage) => void) | undefined;
}

/** Explicit stream lifecycle: open while accepting items, closed once drained before final reply. */
type StreamPhase =
  | { readonly _tag: "open"; readonly pending: Promise<void> }
  | { readonly _tag: "closed" };

/** Coordinates ordered stream posting, spend/usage tracking, and fresh-session retries for one turn. */
export const makeTurnStream = (opts: TurnStreamOptions) => {
  let streamPhase: StreamPhase = { _tag: "open", pending: Promise.resolve() };
  const tracking = {
    reportedNativeId: false,
    didSomething: false,
    startedAnew: false,
  };

  const postStreamInOrder = (payload: Parameters<ControlPlaneClient["postStreamEvent"]>[1]): void => {
    if (streamPhase._tag !== "open") return;
    const next = streamPhase.pending.then(() =>
      streamPhase._tag !== "open" || opts.signal.aborted
        ? undefined
        : opts.runEffect(opts.client.postStreamEvent(opts.runId, payload).pipe(Effect.ignore)),
    );
    streamPhase = { _tag: "open", pending: next };
  };

  const onOutput = (output: TurnOutput): void => {
    const isPriced = output.costMillicents !== undefined || output.addedCostMillicents !== undefined;
    if (isPriced) opts.onSpend?.({ costMillicents: costSoFar(), providerId: opts.providerId });
    tracking.didSomething ||= output.events.some(({ itemType, status }) => itemType !== "token_usage" && status !== "failed");
    if (output.nativeSessionId && (opts.ownNativeId === undefined || tracking.startedAnew) && !tracking.reportedNativeId) {
      tracking.reportedNativeId = true;
      void opts.runEffect(
        opts.client
          .upsertSession({
            ...opts.conversationOf,
            nativeSessionId: output.nativeSessionId,
            status: "active",
          })
          .pipe(Effect.ignore),
      );
    }
    for (const { payloadJson, ...event } of output.events) {
      postStreamInOrder({ ...event, ...(payloadJson ? { payloadJson } : {}), ...opts.place });
    }
  };

  let log = makeTurnLog(onOutput);

  const costSoFar = (): number => (opts.isPaid ? (log.facts().costMillicents ?? 0) : 0);

  const canRetryFresh = (carriedOn: string | undefined, failure: TurnFailure): boolean => {
    const isGone = carriedOn !== undefined && !tracking.didSomething && !failure.costMillicents && !log.facts().costMillicents;
    return isGone && (failure.reason === "crashed" || failure.reason === "failed");
  };

  const resetForFreshRetry = (): void => {
    tracking.startedAnew = true;
    tracking.reportedNativeId = false;
    log = makeTurnLog(onOutput);
  };

  const tellUsed = (ok: boolean): void => {
    const { model = opts.modelToUse, tokens, costMillicents: listPriceMillicents } = log.facts();
    if (!ok && !tracking.didSomething && !listPriceMillicents && (tokens === undefined || tokensInAll(tokens) === 0)) return;
    opts.onUsed?.({
      providerId: opts.providerId,
      model,
      authMode: opts.isPaid && opts.authMode !== "api_key" ? "none" : opts.authMode,
      ok,
      ...(listPriceMillicents === undefined ? {} : { listPriceMillicents }),
      ...(tokens ? { tokens } : {}),
      durationMs: Date.now() - opts.startedAtMs,
    });
  };

  const finishAndDrain = (answerItemId: string, turnEndedWell: boolean) =>
    Effect.gen(function* () {
      for (const begun of log.unfinished()) {
        if (begun.itemId !== answerItemId) {
          postStreamInOrder({ ...endOfStreamItem(begun, turnEndedWell), ...opts.place });
        }
      }
      if (streamPhase._tag === "open") {
        const pending = streamPhase.pending;
        yield* Effect.promise(() => pending).pipe(
          Effect.raceFirst(untilAborted(opts.signal)),
          Effect.timeout(Duration.seconds(5)),
          Effect.ignore,
        );
      }
      streamPhase = { _tag: "closed" };
    });

  return {
    addOutput: (output: TurnOutput) => log.add(output),
    costSoFar,
    facts: () => log.facts(),
    answer: () => log.answer(),
    didSomething: () => tracking.didSomething,
    startedAnew: () => tracking.startedAnew,
    canRetryFresh,
    resetForFreshRetry,
    tellUsed,
    finishAndDrain,
  };
};
