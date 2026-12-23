/**
 * A conversation as a person reads it: each turn is what was asked, what the agent did about it and what it answered.
 * The messages and the agent's steps are stored apart, and neither says how its turn ended, so that is worked out here.
 */
import { Schema } from "effect";
import { saidIn, stepOf, wasCutShort, type WorkState, type WorkStep } from "@wb/features/runs/agent-work";
import { parseJsonSafe } from "@wb/lib/format";
import type { AgentConversation, AgentMessageRow, AgentStreamItemRow } from "@wb/lib/types";

/** One thing in the thread. A row's key stays the same while the thread grows. */
export type ThreadRow = { readonly key: string } & (
  | { readonly kind: "question"; readonly message: AgentMessageRow; readonly byPerson: boolean }
  /** How long the agent worked on what was asked, or since when it does. Its work may be folded away under it. */
  | { readonly kind: "turn"; readonly state: WorkState; readonly since: string; readonly ms: number | null; readonly foldable: boolean; readonly open: boolean }
  | { readonly kind: "work"; readonly steps: ReadonlyArray<WorkStep> }
  | { readonly kind: "text"; readonly text: string; readonly live: boolean }
  | { readonly kind: "thinking" }
  | { readonly kind: "answer"; readonly message: AgentMessageRow }
  | { readonly kind: "error"; readonly title: string; readonly text: string }
  | { readonly kind: "compacted" }
  | { readonly kind: "note"; readonly text: string }
);

interface Turn {
  readonly asked: Array<AgentMessageRow>;
  /** Where the answer is written: made before the agent does anything, and filled as it speaks. */
  place?: AgentStreamItemRow;
  readonly did: Array<AgentStreamItemRow>;
  answer?: AgentMessageRow;
  readonly notes: Array<AgentMessageRow>;
}

const AnswerFactsSchema = Schema.Struct({
  durationMs: Schema.optionalKey(Schema.Number),
  rateLimited: Schema.optionalKey(Schema.Boolean),
  failedForNow: Schema.optionalKey(Schema.Boolean),
});
const factsOf = (answer: AgentMessageRow | undefined) => parseJsonSafe(AnswerFactsSchema, answer?.metadata_json, {});

const MarkSchema = Schema.Struct({ askedBy: Schema.optionalKey(Schema.String) });
/** A person's question, and not one of a step. A step marks its own, and before it did they had no mode but the normal one. */
const isByPerson = ({ mode, metadata_json }: AgentMessageRow) => mode !== "normal" && parseJsonSafe(MarkSchema, metadata_json, {}).askedBy !== "factory";

/** An error that the agent met, which is no step of its work. */
const isError = ({ item_type, status, payload_json }: AgentStreamItemRow) => item_type === "dynamic_tool_call" && status === "failed" && payload_json === "{}";

/** The turns in the order in which they were asked. */
const turnsOf = ({ messages, items }: AgentConversation): ReadonlyArray<Turn> => {
  // What was said at the same instant as a step was asked before it, or answers it.
  const place = (role: string) => (role === "user" ? 0 : 2);
  const told = [
    ...messages.map((message) => ({ at: message.created_at, place: place(message.role), message })),
    ...items.filter(({ item_type }) => item_type !== "token_usage").map((item) => ({ at: item.created_at, place: 1, item })),
  ].sort((one, other) => (one.at === other.at ? one.place - other.place : one.at < other.at ? -1 : 1));

  const turns: Array<Turn> = [];
  const begin = (): Turn => {
    const turn: Turn = { asked: [], did: [], notes: [] };
    turns.push(turn);
    return turn;
  };
  let turn = begin();
  const isOver = () => turn.answer !== undefined || turn.notes.length > 0;
  for (const each of told) {
    if ("item" in each) {
      const { item } = each;
      const isText = item.item_type === "message_delta";
      // Another place after this one was given up means that the question was asked again.
      const isAnew = isText && turn.place !== undefined && turn.place.status !== "inProgress" && turn.place.updated_at <= item.created_at;
      if (isOver() || isAnew) turn = begin();
      if (isText && turn.place === undefined) turn.place = item;
      else turn.did.push(item);
    } else if (each.message.role === "user") {
      if (isOver() || turn.place !== undefined || turn.did.length > 0) turn = begin();
      turn.asked.push(each.message);
    } else if (each.message.role === "assistant") {
      if (isOver()) turn = begin();
      turn.answer = each.message;
    } else {
      turn.notes.push(each.message);
    }
  }
  return turns;
};

const stateOfTurn = ({ answer, place, did }: Turn, isLive: boolean): WorkState => {
  if (answer === undefined) return isLive ? "live" : "stopped";
  const { rateLimited, failedForNow } = factsOf(answer);
  const hasFailed = place ? place.status === "failed" : (rateLimited ?? false) || (failedForNow ?? false) || did.some(isError);
  return hasFailed ? "failed" : "done";
};

/** The state of a step. One that is still told as going on has ended with its turn, whoever forgot to say so. */
const stateOfStep = (item: AgentStreamItemRow, turn: WorkState, isNewest: boolean): WorkState => {
  if (item.item_type === "reasoning") return turn === "live" && isNewest && item.status === "inProgress" ? "live" : "done";
  if (item.status === "failed") return wasCutShort(item) ? "stopped" : "failed";
  if (item.status !== "inProgress" || turn === "done") return "done";
  return turn === "live" ? "live" : "stopped";
};

const textOf = (item: AgentStreamItemRow | undefined): string => (item === undefined ? "" : saidIn(item).trim());

const errorRow = (key: string, title: string, text: string): ThreadRow => ({
  key,
  kind: "error",
  title: /quota|rate limit/i.test(title) ? "The provider's usage limit was reached" : "The agent stopped before it was done",
  text,
});

/** What the agent did in a turn. Steps that nothing comes between are one row. */
const workRows = ({ did, place, answer }: Turn, state: WorkState): ReadonlyArray<ThreadRow> => {
  const said = textOf(place);
  const rows: Array<ThreadRow> = [];
  let steps: Array<WorkStep> = [];
  const end = () => {
    const [first] = steps;
    if (first) rows.push({ key: `work:${first.item.id}`, kind: "work", steps });
    steps = [];
  };
  did.forEach((item, index) => {
    const key = item.id;
    if (item.item_type === "message_delta") {
      const text = textOf(item);
      // Some agents write their answer a second time where they said it.
      if (text === "" || text === answer?.content_text.trim() || text === said) return;
      end();
      rows.push({ key, kind: "text", text, live: state === "live" && item.status === "inProgress" });
    } else if (item.item_type === "context_compaction") {
      end();
      rows.push({ key, kind: "compacted" });
    } else if (isError(item)) {
      if (state === "failed") return;
      end();
      rows.push(errorRow(key, item.title, item.detail_text));
    } else {
      steps.push(stepOf(item, stateOfStep(item, state, index === did.length - 1 && said === "")));
    }
  });
  end();
  return rows;
};

/** What the agent answered, and why it did not when it failed. */
const answerRows = ({ answer, place, did }: Turn, state: WorkState): ReadonlyArray<ThreadRow> => {
  if (answer === undefined) {
    const text = textOf(place);
    return text === "" || place === undefined ? [] : [{ key: place.id, kind: "text", text, live: state === "live" }];
  }
  const row: ThreadRow = { key: answer.id, kind: "answer", message: answer };
  if (state !== "failed") return [row];
  const error = did.filter(isError).at(-1);
  const title = factsOf(answer).rateLimited ? "rate limit" : (error?.title ?? place?.title ?? "");
  const isAllItSaid = error !== undefined && error.detail_text.trim() === answer.content_text.trim();
  return [...(isAllItSaid ? [] : [row]), errorRow(`error:${answer.id}`, title, error?.detail_text ?? "")];
};

const millisBetween = (from: string, to: string): number => Math.max(0, Date.parse(to) - Date.parse(from));

const rowsOfTurn = (turn: Turn, isLive: boolean, toggled: ReadonlyArray<string>): ReadonlyArray<ThreadRow> => {
  const { asked, place, did, answer, notes } = turn;
  const questions = asked.map((message): ThreadRow => ({ key: message.id, kind: "question", message, byPerson: isByPerson(message) }));
  const noted = notes.map(({ id, content_text: text }): ThreadRow => ({ key: id, kind: "note", text }));
  const begun = place ?? did[0] ?? (isLive ? asked.at(-1) : undefined) ?? answer;
  // Nobody has taken it up yet.
  if (begun === undefined) return [...questions, ...noted];

  const state = stateOfTurn(turn, isLive);
  const work = workRows(turn, state);
  const last = answerRows(turn, state);
  const key = `turn:${begun.id}`;
  // What an ended turn did is a detail, unless it is all that there is.
  const foldable = state !== "live" && work.some(({ kind }) => kind !== "compacted");
  const open = foldable && (state === "stopped") !== toggled.includes(key);
  const ended = answer?.created_at ?? [...did, ...(place ? [place] : [])].reduce((latest, { updated_at }) => (updated_at > latest ? updated_at : latest), begun.created_at);
  const ms = state === "live" ? null : (factsOf(answer).durationMs ?? place?.duration_ms ?? millisBetween(begun.created_at, ended));
  const goesOn = [...work, ...last].some((row) => (row.kind === "text" && row.live) || (row.kind === "work" && row.steps.some((step) => step.state === "live")));
  return [
    ...questions,
    { key, kind: "turn", state, since: begun.created_at, ms, foldable, open },
    ...(foldable && !open ? work.filter(({ kind }) => kind === "compacted") : work),
    ...last,
    ...(state === "live" && !goesOn ? [{ key: `thinking:${begun.id}`, kind: "thinking" } as const] : []),
    ...noted,
  ];
};

/**
 * The rows of a conversation. `isLive` says that an agent works on it right now, which only its run and its session
 * know. `toggled` holds the keys of the turns that a person opened or folded.
 */
export const threadRows = (conversation: AgentConversation, { isLive, toggled }: { readonly isLive: boolean; readonly toggled: ReadonlyArray<string> }): ReadonlyArray<ThreadRow> => {
  const turns = turnsOf(conversation);
  return turns.flatMap((turn, index) => rowsOfTurn(turn, isLive && index === turns.length - 1, toggled));
};
