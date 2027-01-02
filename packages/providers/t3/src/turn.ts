/** One turn: a new thread in T3 Code, or another message in one, followed until T3 says that its run has ended. */
import { randomUUID } from "node:crypto";
import {
  AGENT_KILL_GRACE_MS,
  callEvent,
  classifyToolType,
  lendByMessage,
  makeTurnLog,
  messageEvent,
  type NormalizedStreamEvent,
  reasonOf,
  thoughtEvent,
  type TurnFailure,
  turnFailure,
  type TurnLog,
  type TurnRequest,
  type TurnResult,
  type TurnSettings,
} from "@factorify/provider-core";
import { Effect, Schema } from "effect";
import { t3Info } from "./info";
import type { Mcp } from "./mcp";
import { projectFor } from "./projects";
import { asTurnFailure, T3Error } from "./server";

/** How long T3 holds each question whether the turn has ended. What the agent said meanwhile is read after it. */
const POLL_MS = 1_000;
const TITLE_CHARS = 60;
/** The most T3 gives of one item at a time. */
const MAX_ITEM_CHARS = 20_000;

/**
 * T3's strictest mode. Nobody is there to approve anything, so a thread that asks is stopped. It also asks before an
 * agent calls a tool of a server that its project has, so a turn's tools are lent by message.
 */
const RUNTIME_MODE = "approval-required";
const ALONE = "(Nobody watches this thread. Do not ask questions or for approval: do what you may do without it, and give your answer as your last message.)";

const Started = Schema.Struct({ threadId: Schema.String, runId: Schema.String });
type Started = typeof Started.Type;
const Run = Schema.Struct({ runId: Schema.NullOr(Schema.String), status: Schema.String });
const Waited = Schema.Struct({ ...Run.fields, timedOut: Schema.Boolean, resultRun: Schema.optional(Run) });
const Item = Schema.Struct({
  position: Schema.Int,
  itemId: Schema.String,
  runId: Schema.NullOr(Schema.String),
  type: Schema.String,
  status: Schema.String,
  title: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  /** A command's text once more, in its two parts. Older versions of T3 leave them out. */
  commandInput: Schema.optional(Schema.String),
  commandOutput: Schema.optional(Schema.String),
  nextTextOffset: Schema.optional(Schema.NullOr(Schema.Int)),
});
type Item = typeof Item.Type;
const Page = Schema.Struct({
  thread: Schema.Struct({ pendingRequestCount: Schema.Int }),
  items: Schema.Array(Item),
  nextPosition: Schema.NullOr(Schema.Int),
  hasMore: Schema.Boolean,
});

const ENDED = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);
const STATUSES: Readonly<Record<string, NormalizedStreamEvent["status"]>> = { completed: "completed", failed: "failed", cancelled: "failed", interrupted: "failed" };
const ITEM_TYPES: Readonly<Record<string, NormalizedStreamEvent["itemType"]>> = {
  command_execution: "command_execution",
  file_change: "file_change",
  file_search: "web_search",
  web_search: "web_search",
};
/** What a thread holds besides what its agent said and did. */
const NOT_THE_AGENT = new Set(["user_message", "checkpoint", "thread_created", "system_notice", "notification", "run_interrupt_request", "run_interrupt_result"]);

const wait = (mcp: Mcp, { threadId, runId }: Started, timeoutMs: number) =>
  Effect.map(mcp.call("t3_thread_wait", { threadId, runId, timeoutMs, untilDelegatedWorkSettled: true }, Waited), ({ timedOut, resultRun, ...run }) => {
    // The run whose answer counts is another one when work it left in the background reported back later.
    const last = resultRun ?? run;
    return !timedOut && ENDED.has(last.status) ? last : undefined;
  });

/** Hands on what the thread's items say, each piece once. */
const makeReader = (mcp: Mcp, threadId: string, turnId: string, log: TurnLog, start: number) => {
  /** Everything up to here is finished and handed on. */
  let after = start;
  const shown = new Map<string, { readonly chars: number; readonly status: string }>();
  const messages = new Map<string, Item>();
  let problem = "";

  const show = (item: Item): void => {
    const { itemId, type, status } = item;
    const text = item.text ?? "";
    const before = shown.get(itemId);
    const added = text.slice(before?.chars ?? 0);
    shown.set(itemId, { chars: text.length, status });
    if (type === "error") problem = text || problem;
    if (type === "assistant_message") {
      messages.set(itemId, item);
      if (added) log.add({ assistantDelta: added, finalAssistantText: text, events: [messageEvent(turnId, added, { append: true })] });
      return;
    }
    if (NOT_THE_AGENT.has(type)) return;
    const isChanged = before?.status !== status;
    const standing = STATUSES[status] ?? "inProgress";
    const id = `${turnId}_${itemId}`;
    if (type === "reasoning") {
      if (added || (isChanged && before)) log.add({ events: [thoughtEvent(id, added, { append: true, done: standing !== "inProgress" })] });
    } else if (isChanged) {
      const { commandInput: command, commandOutput = "" } = item;
      const title = command ?? item.title ?? type.replaceAll("_", " ");
      const call = { itemId: id, itemType: ITEM_TYPES[type] ?? classifyToolType(title), title, command };
      log.add({ events: [callEvent(call, standing, command === undefined ? text : commandOutput)] });
    }
  };

  const page = (input: Schema.JsonObject) =>
    mcp.call("t3_thread_read", { threadId, view: "activity", runLimit: 1, maxCharsPerItem: MAX_ITEM_CHARS, ...input }, Page);

  return {
    /** Read on. Answers whether the thread waits for a person. */
    read: Effect.gen(function* () {
      let from: number | null = after;
      let finished = true;
      let waits = false;
      while (from !== null) {
        const { thread, items, nextPosition, hasMore }: typeof Page.Type = yield* page({ afterPosition: from, limit: 100 });
        for (const item of items) {
          show(item);
          finished = finished && ENDED.has(item.status);
          if (finished) after = item.position;
        }
        waits = thread.pendingRequestCount > 0;
        from = hasMore ? nextPosition : null;
      }
      return waits;
    }),
    /** The run's last message, whole. A withdrawn one stays in the thread without its text. */
    answer: (runId: string | null) =>
      Effect.gen(function* () {
        const last = [...messages.values()].filter((item) => item.runId === runId && item.text).at(-1);
        let text = last?.text ?? "";
        let next = last?.nextTextOffset;
        while (last !== undefined && typeof next === "number") {
          const [more] = (yield* page({ itemId: last.itemId, textOffset: next })).items;
          text += more?.text ?? "";
          next = more?.text ? more.nextTextOffset : undefined;
        }
        return text.trim();
      }),
    problem: () => problem,
  };
};

/** Follow a run to its end. Gives the agent's answer. */
const follow = (
  mcp: Mcp,
  started: Started,
  opts: { readonly turnId: string; readonly log: TurnLog; readonly after: number; readonly onEnd: () => void },
): Effect.Effect<string, TurnFailure | T3Error> =>
  Effect.gen(function* () {
    const { turnId, log, after, onEnd } = opts;
    log.add({ nativeSessionId: started.threadId, events: [] });
    const reader = makeReader(mcp, started.threadId, turnId, log, after);
    const fail = (message: string) => turnFailure(reasonOf(message) ?? "failed", message, { ...log.facts(), said: log.answer() || undefined });
    while (true) {
      const run = yield* wait(mcp, started, POLL_MS);
      if (run) onEnd();
      const waitsForSomeone = yield* reader.read;
      if (run === undefined) {
        if (!waitsForSomeone) continue;
        return yield* turnFailure("failed", "The agent asked for approval or for an answer in T3 Code, and nobody is there to give it. The thread was stopped", {
          ...log.facts(),
          said: log.answer() || undefined,
        });
      }
      if (run.status === "failed") return yield* fail(reader.problem() || "T3 Code says that the turn failed, and not why");
      if (run.status !== "completed") return yield* fail("The turn was stopped in T3 Code");
      return (yield* reader.answer(run.runId)) || (yield* fail(reader.problem() || "The agent ended without an answer"));
    }
  });

/** Stop the thread and what it started, and wait until T3 says that it has ended. */
const stop = (mcp: Mcp, started: Started) =>
  Effect.gen(function* () {
    const { threadId, runId } = started;
    yield* mcp.call("t3_thread_interrupt", { threadId, stop: true, reason: "Factorify stopped the turn", clientRequestId: randomUUID() }, Schema.Json);
    if (yield* wait(mcp, started, AGENT_KILL_GRACE_MS)) return;
    yield* mcp.call("t3_thread_force_stop", { threadId, runId }, Schema.Json);
    yield* wait(mcp, started, AGENT_KILL_GRACE_MS);
  }).pipe(Effect.catch(({ message }) => Effect.logWarning(`Could not stop T3 Code's thread ${started.threadId}: ${message}`)));

const titleOf = (prompt: string): string => {
  const line = prompt.trim().split("\n", 1)[0] ?? "";
  return `Factorify: ${line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS).trimEnd()}...` : line}`;
};

export interface ThreadModel {
  readonly instanceId: string;
  readonly model: string;
}

interface Message {
  readonly tool: "t3_thread_launch" | "t3_thread_send";
  readonly input: Schema.JsonObject;
  /** The place in the thread after which the turn's items come. */
  readonly after: number;
}

/** How to send a message to a thread that is there. */
const messageIn = (mcp: Mcp, threadId: string, message: string) =>
  Effect.map(
    mcp.call("t3_thread_read", { threadId, view: "activity", runLimit: 1, limit: 1, maxCharsPerItem: 1 }, Page),
    ({ items }): Message => ({ tool: "t3_thread_send", input: { threadId, message }, after: items.at(-1)?.position ?? -1 }),
  );

/** How to send the prompt. */
const messageFor = (mcp: Mcp, records: string, { conversation, prompt, workspacePath }: TurnRequest, model: ThreadModel | undefined, settings: TurnSettings) =>
  Effect.gen(function* () {
    const modelSelection = model && { ...model, ...(Object.keys(settings).length > 0 ? { options: settings } : {}) };
    // T3 cannot copy a conversation, so one that is to be forked starts anew.
    if (conversation && !conversation.fork) {
      const { nativeSessionId: threadId } = conversation;
      // A message cannot name a model: its thread has one.
      if (modelSelection) yield* mcp.call("t3_thread_configure", { threadId, modelSelection }, Schema.Json);
      return yield* messageIn(mcp, threadId, prompt);
    }
    const projectId = yield* projectFor(mcp, records, workspacePath);
    return {
      tool: "t3_thread_launch",
      input: {
        projectId,
        title: titleOf(prompt),
        runtimeMode: RUNTIME_MODE,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        ...(modelSelection ? { modelSelection } : {}),
        message: `${prompt}\n\n${ALONE}`,
      },
      after: -1,
    } satisfies Message;
  });

/** T3 takes 120,000 characters in one message. */
const LONGEST_PROMPT = 120_000 - ALONE.length - 2;

export const runThread = (mcp: Mcp, records: string, request: TurnRequest, model: ThreadModel | undefined, settings: TurnSettings): Effect.Effect<TurnResult, TurnFailure> =>
  Effect.gen(function* () {
    const log = makeTurnLog(request.onOutput);
    /** Known once the prompt has been sent. */
    let threadId: string | undefined;
    const say = (prompt: string) =>
      Effect.gen(function* () {
        if (prompt.length > LONGEST_PROMPT) {
          return yield* turnFailure("failed", `The prompt has ${prompt.length} characters, and ${t3Info.displayName} takes ${LONGEST_PROMPT} at most`);
        }
        const { tool, input, after } = yield* threadId === undefined ? messageFor(mcp, records, { ...request, prompt }, model, settings) : messageIn(mcp, threadId, prompt);
        let ended = false;
        return yield* Effect.acquireUseRelease(
          // Never interrupted between sending a message and learning which thread to stop.
          mcp.call(tool, { ...input, clientRequestId: randomUUID() }, Started),
          (started) => {
            threadId = started.threadId;
            return follow(mcp, started, { turnId: request.turnId, log, after, onEnd: () => (ended = true) });
          },
          (started) => (ended ? Effect.void : stop(mcp, started)),
        );
      });
    const text = yield* lendByMessage(request, log, say, LONGEST_PROMPT);
    return { ...log.facts(), text };
  }).pipe(Effect.mapError((error) => (error instanceof T3Error ? asTurnFailure(error) : error)));
