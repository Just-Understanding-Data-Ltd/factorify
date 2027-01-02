/**
 * Pure CSV row parser (explicit state machine) and run completion outcome planner
 * extracted from queues-andon.ts.
 */
import type { Schema } from "effect";
import type { Artifact } from "@factorify/sdk/protocol";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { attemptsUsed, hadCost, nextNotBefore, rewardForPassing } from "@domains/factory-runs";
import type { FactorifyConfig } from "@factorify/config";
import type { WorkerCompleteInput } from "../platform/schemas";
import { completionFailureKind, SHUTDOWN_SIGNATURE } from "./worker-runtime";

/** How an attempt ended: its worker gave it back, or its workflow ended. Only the second can be `ok`, and has what is added here. */
export interface AttemptCompletion extends Omit<WorkerCompleteInput, "ok"> {
  readonly ok: boolean;
  /** The run's result. */
  readonly artifact?: Artifact | undefined;
  /** What the run's workflow returned, for a parent workflow that waits on this run; absent when it did not finish. */
  readonly value?: Schema.Json | undefined;
  readonly signalsGivenUp?: ReadonlyArray<string> | undefined;
  /** What failed the run's workflow, by its name. */
  readonly errorStep?: string | undefined;
  /** What it failed with, when that has a type of its own: a parent workflow catches it by that. */
  readonly errorFailure?: Schema.Json | undefined;
}

/** What may stand between the fields of a CSV. A spreadsheet writes semicolons where commas are for decimals. */
const SEPARATORS = [",", ";", "\t"];

export interface CsvRow {
  readonly start: number;
  readonly cells: ReadonlyArray<string>;
}

interface CsvParserState {
  mode: "unquoted" | "quoted";
  start: number;
  row: Array<string>;
  field: string;
  separator: string | undefined;
}

const flushField = (parser: CsvParserState): void => {
  parser.row.push(parser.field.trim());
  parser.field = "";
};

const flushRow = (parser: CsvParserState, rows: Array<CsvRow>): void => {
  flushField(parser);
  if (parser.row.some((cell) => cell !== "")) rows.push({ start: parser.start, cells: parser.row });
  parser.row = [];
};

const stepQuoted = (parser: CsvParserState, csvText: string, index: number): number => {
  const ch = csvText.charAt(index);
  if (ch !== '"') {
    parser.field += ch;
    return index;
  }
  if (csvText[index + 1] === '"') {
    parser.field += '"';
    return index + 1;
  }
  parser.mode = "unquoted";
  return index;
};

const stepUnquoted = (parser: CsvParserState, rows: Array<CsvRow>, ch: string, index: number): void => {
  if (ch === '"' && parser.field.trim() === "") {
    parser.mode = "quoted";
    return;
  }
  if (ch === "\n" || ch === "\r") {
    flushRow(parser, rows);
    parser.start = index + 1;
    return;
  }
  if (rows.length === 0 && SEPARATORS.includes(ch)) parser.separator ??= ch;
  if (ch === parser.separator) flushField(parser);
  else parser.field += ch;
};

/**
 * Splits CSV text into rows of cells, without the empty ones, each with where it starts. Quoted cells may hold
 * separators, doubled quotes and line breaks. The first separator in the first line is the one of the whole text. Where
 * that has none, there is one column, and each line is one cell (INV-DISPATCH-100).
 */
export const parseCsvRows = (csvText: string): ReadonlyArray<CsvRow> => {
  const rows: Array<CsvRow> = [];
  const parser: CsvParserState = { mode: "unquoted", start: 0, row: [], field: "", separator: undefined };
  for (let i = 0; i < csvText.length; i += 1) {
    if (parser.mode === "quoted") i = stepQuoted(parser, csvText, i);
    else stepUnquoted(parser, rows, csvText.charAt(i), i);
  }
  flushRow(parser, rows);
  return rows;
};

/** Explicit outcome plan for completing a worker attempt inside a single SQLite transaction. */
export interface CompletionPlan {
  readonly nextStatus: "cancelled" | "passed" | "queued" | "failed";
  readonly isReleased: boolean;
  readonly paid: boolean;
  readonly retryAt: string | null;
  readonly failureKind: ReturnType<typeof completionFailureKind> | undefined;
  readonly armReward: number | null;
  readonly transitionReason: string | undefined;
  readonly eventOutcome: string;
  readonly attemptOutcome: "released" | "retried" | "cancelled" | "passed" | "failed";
}

export const planAttemptCompletion = (
  tx: ControlPlaneSqlite,
  input: AttemptCompletion,
  run: { readonly factory_id: string; readonly rubric_score: number | null },
  retry: FactorifyConfig["retry"],
  context: { readonly cancelRequest: { readonly note?: string | null | undefined } | undefined; readonly at: string },
): CompletionPlan => {
  const { cancelRequest, at } = context;
  const mayRetry = cancelRequest === undefined && !input.ok && input.retryable === true;
  const isReleased = mayRetry && input.errorSignature === SHUTDOWN_SIGNATURE;
  const paid = !input.ok && hadCost(tx, input);
  const { used, made } = attemptsUsed(tx, input.runId, { at, signature: input.errorSignature, paid });
  const retryAt = mayRetry && !isReleased && used < retry.maxAttempts ? nextNotBefore(made, retry, new Date(at)) : null;

  const nextStatus: CompletionPlan["nextStatus"] = (() => {
    if (cancelRequest !== undefined) return "cancelled";
    if (input.ok) return "passed";
    if (isReleased || retryAt !== null) return "queued";
    return "failed";
  })();

  const failureKind = input.ok ? undefined : completionFailureKind(input.errorSignature);
  const armReward = (() => {
    if (nextStatus === "passed") {
      return rewardForPassing(tx, { runId: input.runId, factoryId: run.factory_id, score: run.rubric_score, endedAt: at });
    }
    if (nextStatus === "failed" && failureKind === "stage") return 0;
    return null;
  })();

  const transitionReason = (() => {
    if (cancelRequest !== undefined) return cancelRequest.note ?? "cancel_requested";
    if (isReleased) return SHUTDOWN_SIGNATURE;
    if (retryAt !== null) return "retryable_failure";
    return undefined;
  })();

  const eventOutcome = (() => {
    if (isReleased) return "released";
    if (nextStatus === "queued") return "requeued";
    return nextStatus;
  })();
  const attemptOutcome: CompletionPlan["attemptOutcome"] = (() => {
    if (isReleased) return "released";
    if (nextStatus === "queued") return "retried";
    return nextStatus;
  })();

  return {
    nextStatus,
    isReleased,
    paid,
    retryAt,
    failureKind,
    armReward,
    transitionReason,
    eventOutcome,
    attemptOutcome,
  };
};
