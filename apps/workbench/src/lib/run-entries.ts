/** Reading a typed workflow's run: its journal's entries, in the order they started. */
import { Schema } from "effect";
import { isTerminalRunStatus } from "@factorify/application/control-plane/schemas";
import { criteriaIn, type CriterionResult, isNote, type RunEntry, WorkflowRefSchema, type WorkflowRef } from "@factorify/sdk/protocol";
import { parseJsonSafe } from "./format";

const PinnedWorkflowSchema = Schema.Struct({ workflow: Schema.optionalKey(WorkflowRefSchema) });

/** The workflow a run is pinned to, or null for a run from before workflows were code. */
export const pinnedWorkflow = (manifestJson: string): WorkflowRef | null =>
  parseJsonSafe(PinnedWorkflowSchema, manifestJson, {}).workflow ?? null;

/** A forgotten entry keeps its name, so only the name and its start tell two apart. */
export const entryKey = (entry: RunEntry): string => `${entry.name}@${entry.startedSeq}`;

const inStartOrder = (entries: ReadonlyArray<RunEntry>): ReadonlyArray<RunEntry> =>
  [...entries].sort((a, b) => a.startedSeq - b.startedSeq);

/** The entries that still count, without those a rewind or a rerun sent back. */
export const currentEntries = (entries: ReadonlyArray<RunEntry>): ReadonlyArray<RunEntry> =>
  inStartOrder(entries.filter((entry) => entry.status !== "forgotten"));

export const forgottenEntries = (entries: ReadonlyArray<RunEntry>): ReadonlyArray<RunEntry> =>
  inStartOrder(entries.filter((entry) => entry.status === "forgotten"));

/** Whether a run can go back to this entry: only what finished can be done again, and never a step's note by itself. */
export const canRewindTo = ({ status, name }: RunEntry): boolean => (status === "completed" || status === "failed") && !isNote(name);

/**
 * What going back to `entry` does again besides itself, as the control plane decides it (INV-WF-020): everything that
 * started after it finished, and in a run that ended without passing also what failed.
 */
export const doneAgainWith = (entries: ReadonlyArray<RunEntry>, entry: RunEntry, runStatus: string): ReadonlyArray<RunEntry> => {
  const { finishedSeq } = entry;
  const failedToo = runStatus !== "passed" && isTerminalRunStatus(runStatus);
  return currentEntries(entries).filter(
    (other) => other.name !== entry.name && ((finishedSeq !== null && other.startedSeq > finishedSeq) || (failedToo && other.status === "failed")),
  );
};

/** The entry to look at first: what the run is doing or waiting for now, else the last thing it did. */
export const entryInFocus = (entries: ReadonlyArray<RunEntry>): RunEntry | null => {
  const current = currentEntries(entries);
  return (
    current.find((entry) => entry.status === "running") ??
    current.find((entry) => entry.status === "waiting") ??
    current.at(-1) ??
    null
  );
};

export const entryDurationMs = ({ durationMs, startedAt, finishedAt }: RunEntry): number | null =>
  durationMs ?? (finishedAt === null ? null : Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)));

export const entryKindLabel = (kind: RunEntry["kind"]): string => (kind === "child" ? "child run" : kind);

/** A value as a person reads it: text stays text, anything else is JSON. */
export const valueText = (value: Schema.Json): string => (typeof value === "string" && value !== "" ? value : JSON.stringify(value));

/** How each criterion of the rubric did, when an eval was judged by criterion. */
export const criteriaOf = ({ kind, outcome }: RunEntry): ReadonlyArray<CriterionResult> => (kind === "eval" && outcome?.ok ? criteriaIn(outcome.value) : []);

/** An entry's output or error as text, or null while it has neither. */
export const outcomeText = ({ outcome }: RunEntry): string | null => {
  if (outcome === null) return null;
  if (!outcome.ok) return outcome.error.message;
  return valueText(outcome.value);
};

export interface EntrySignals {
  /** The signals the run waits for, by name. */
  readonly awaited: ReadonlyArray<string>;
  readonly awaitsReview: boolean;
  /** The entries a reviewer may send the run back to. */
  readonly rewindTo: ReadonlyArray<string>;
}

/** What can be signalled to a run, given its entries. */
export const entrySignals = (entries: ReadonlyArray<RunEntry>): EntrySignals => {
  const current = currentEntries(entries);
  const waiting = current.filter((entry) => entry.status === "waiting");
  return {
    awaited: waiting.filter((entry) => entry.kind === "signal").map((entry) => entry.name),
    awaitsReview: waiting.some((entry) => entry.kind === "review"),
    rewindTo: current.filter(canRewindTo).map((entry) => entry.name),
  };
};
