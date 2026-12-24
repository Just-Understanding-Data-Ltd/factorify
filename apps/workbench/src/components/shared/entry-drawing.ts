import type { RunEntry } from "@factorify/sdk/protocol";
import type { GraphDrawing } from "@wb/components/shared/graph-canvas";
import { buildEntryGraph } from "@wb/lib/entry-graph";
import { fmtDuration, fmtNumber, fmtShortTime } from "@wb/lib/format";
import { entryDurationMs, entryKindLabel } from "@wb/lib/run-entries";

const nodeNote = (entry: RunEntry): string => {
  if (entry.score !== null) return fmtNumber(entry.score);
  if (entry.status === "waiting" && entry.wakeAt !== null) return fmtShortTime(entry.wakeAt);
  const durationMs = entryDurationMs(entry);
  return durationMs === null ? entry.status : fmtDuration(durationMs);
};

/** A run's entries as `GraphCanvas` draws them. */
export const entryDrawing = (entries: ReadonlyArray<RunEntry>): GraphDrawing => {
  const graph = buildEntryGraph(entries);
  return {
    ...graph,
    nodes: graph.nodes.map(({ entry, ...box }) => ({
      ...box,
      id: entry.name,
      status: entry.status,
      kind: entryKindLabel(entry.kind),
      note: nodeNote(entry),
    })),
  };
};
