/** What a run of a typed workflow waits for, in words. */
import { Schema } from "effect";
import { isTerminalRunStatus } from "@factorify/application/control-plane/schemas";
import { type RunEntry, workflowKey } from "@factorify/sdk/protocol";
import { fmtDateTime, parseJsonSafe } from "../lib/format";
import { currentEntries, valueText } from "./run-entries";
import type { RunRow, WorkerRow, WorkflowRun } from "./types";

export interface RunWait {
  readonly text: string;
  /** Nothing will change until a person does something about it. */
  readonly stuck: boolean;
  /** The entry that waits, to look it up. */
  readonly entryName?: string;
  readonly childRunId?: string;
  /** What a review asks the reviewer to look at. */
  readonly show?: string;
}

const parseNames = (json: string | null | undefined): ReadonlyArray<string> =>
  parseJsonSafe(Schema.Array(Schema.String), json, []);

const waitText = (entry: RunEntry): string => {
  switch (entry.kind) {
    case "review":
      return `A review: ${entry.name}`;
    case "timer":
      return entry.wakeAt === null ? `The timer ${entry.name}` : `The timer ${entry.name}, until ${fmtDateTime(entry.wakeAt)}`;
    case "signal":
      return `The signal ${entry.name}`;
    case "child":
      return `The child run ${entry.name}${entry.childRunId === null ? "" : ` (${entry.childRunId})`}`;
    case "step":
    case "eval":
      return entry.name;
  }
};

const listInWords = new Intl.ListFormat("en", { type: "conjunction" });

const waitForWorker = (needs: ReadonlyArray<string>, able: ReadonlyArray<WorkerRow>): RunWait => {
  const having = able.filter((worker) => {
    const has = parseNames(worker.capabilities_json);
    return needs.every((need) => has.includes(need));
  });
  const worker = `A worker with ${listInWords.format(needs)}`;
  return having.length === 0
    ? { text: `${worker}, and none is online`, stuck: true }
    : { text: `${worker}: ${listInWords.format(having.map(({ worker_id }) => worker_id))}`, stuck: false };
};

/**
 * Everything the run waits for. Any one of its entries wakes it; a worker is needed besides, once it
 * is awake. Empty for a run that is under way or over.
 */
export const describeWaits = (
  run: Pick<RunRow, "status" | "required_capabilities">,
  { workflow, entries, workers }: WorkflowRun,
): ReadonlyArray<RunWait> => {
  if (isTerminalRunStatus(run.status)) return [];
  const waits: Array<RunWait> = currentEntries(entries)
    .filter((entry) => entry.status === "waiting")
    .map((entry) => ({
      text: waitText(entry),
      stuck: false,
      entryName: entry.name,
      ...(entry.childRunId === null ? {} : { childRunId: entry.childRunId }),
      ...(entry.show === undefined ? {} : { show: valueText(entry.show) }),
    }));
  if (run.status === "running") return waits;

  const key = workflowKey(workflow);
  const able = workers.filter((worker) => worker.status === "online" && parseNames(worker.workflows_json).includes(key));
  const needs = parseNames(run.required_capabilities);
  if (able.length === 0) {
    const also = needs.length === 0 ? "" : `, and the next step needs ${listInWords.format(needs)}`;
    return [...waits, { text: `No online worker runs ${key}${also}`, stuck: true }];
  }
  return needs.length === 0 ? waits : [...waits, waitForWorker(needs, able)];
};
