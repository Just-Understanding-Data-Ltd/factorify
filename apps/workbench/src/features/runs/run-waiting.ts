/** What a run of a typed workflow waits for, in words. */
import { isTerminalRunStatus } from "@factorify/application/control-plane/schemas";
import type { RunEntry } from "@factorify/sdk/protocol";
import { fmtDateTime } from "../../lib/format";
import { currentEntries, valueText } from "../../lib/run-entries";
import type { RunRow, WorkflowRun } from "../../lib/types";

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

/**
 * Everything the run waits for, any one of which wakes it, and what keeps a queued run from being started, which its
 * diagnosis found. Empty for a run that is under way or over.
 */
export const describeWaits = (
  { status }: Pick<RunRow, "status">,
  { entries, findings }: Pick<WorkflowRun, "entries" | "findings">,
): ReadonlyArray<RunWait> => {
  if (isTerminalRunStatus(status)) return [];
  const waits = currentEntries(entries)
    .filter((entry) => entry.status === "waiting")
    .map((entry): RunWait => ({
      text: waitText(entry),
      stuck: false,
      entryName: entry.name,
      ...(entry.childRunId === null ? {} : { childRunId: entry.childRunId }),
      ...(entry.show === undefined ? {} : { show: valueText(entry.show) }),
    }));
  const inTheWay = findings
    .filter(({ code }) => code !== "next_in_line")
    .map(({ text, todo }): RunWait => ({ text: todo === undefined ? text : `${text} ${todo}`, stuck: todo !== undefined }));
  return [...waits, ...inTheWay];
};
