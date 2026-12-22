/**
 * The graph of a typed workflow's run. A workflow is code, so nothing says beforehand which entry
 * needs which: the graph is read off the journal. An entry comes after everything that finished
 * before it started, and entries that ran at the same time share a column.
 */
import type { RunEntry } from "@tx-agent-kit/sdk/protocol";
import { currentEntries } from "./run-entries";

export interface EntryNode {
  readonly entry: RunEntry;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** Drawn around a column of so many entries that lines go to the whole of it. */
export interface EntryFrame {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface EntryGraph {
  readonly nodes: ReadonlyArray<EntryNode>;
  /** Which entry directly follows which, by name. */
  readonly links: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  /** The lines to draw, as SVG paths. Fewer than the links where many entries follow many. */
  readonly paths: ReadonlyArray<string>;
  readonly frames: ReadonlyArray<EntryFrame>;
  readonly width: number;
  readonly height: number;
}

const NODE_W = 124;
const NODE_H = 56;
const COLUMN_GAP = 40;
const ROW_GAP = 16;
const LANE_GAP = 40;
const MARGIN = 32;
const FRAME_PAD = 8;
/** How far from an entry a line turns. */
const TURN = 10;
/** Columns continue on a new line after this many, so a long run needs no sideways scrolling. */
const SLOTS_PER_LANE = 7;
/** A column of more entries than this is laid out as a block, several entries wide. */
const MAX_ROWS = 8;

/**
 * The entries each entry directly follows. Of all that finished before it started, one that also
 * finished before another of them started is already implied by that other one and is left out.
 */
const directlyBefore = (entries: ReadonlyArray<RunEntry>): ReadonlyMap<string, ReadonlyArray<string>> =>
  new Map(
    entries.map((entry) => {
      const before = entries.flatMap(({ name, startedSeq, finishedSeq }) =>
        finishedSeq !== null && finishedSeq < entry.startedSeq ? [{ name, startedSeq, finishedSeq }] : [],
      );
      const lastStart = Math.max(...before.map(({ startedSeq }) => startedSeq));
      return [entry.name, before.filter(({ finishedSeq }) => finishedSeq >= lastStart).map(({ name }) => name)];
    }),
  );

const mean = (values: ReadonlyArray<number>): number => values.reduce((sum, value) => sum + value, 0) / values.length;

/** The entries by column, each column ordered so that an entry sits near those it follows. */
const intoColumns = (
  entries: ReadonlyArray<RunEntry>,
  before: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<ReadonlyArray<RunEntry>> => {
  const columnOf = new Map<string, number>();
  const columns: Array<Array<RunEntry>> = [];
  // In start order, so everything before an entry already has its column.
  for (const entry of entries) {
    const column = Math.max(-1, ...(before.get(entry.name) ?? []).map((name) => columnOf.get(name) ?? 0)) + 1;
    columnOf.set(entry.name, column);
    (columns[column] ??= []).push(entry);
  }
  const rowOf = new Map<string, number>();
  return columns.map((column) => {
    const wanted = new Map(
      column.map(({ name }) => {
        const previous = before.get(name) ?? [];
        return [name, previous.length === 0 ? 0 : mean(previous.map((other) => rowOf.get(other) ?? 0))];
      }),
    );
    const ordered = [...column].sort((a, b) => (wanted.get(a.name) ?? 0) - (wanted.get(b.name) ?? 0));
    ordered.forEach(({ name }, row) => rowOf.set(name, row));
    return ordered;
  });
};

/** Where lines meet an entry: its own sides, or those of the block it is in. */
interface Anchor {
  readonly left: number;
  readonly right: number;
  readonly y: number;
  readonly laneTop: number;
}

const blockSlots = (count: number): number =>
  count <= MAX_ROWS ? 1 : Math.min(SLOTS_PER_LANE, Math.ceil(count / MAX_ROWS));

const blockHeight = (count: number): number => {
  const rows = Math.ceil(count / blockSlots(count));
  return rows * NODE_H + (rows - 1) * ROW_GAP;
};

const place = (columns: ReadonlyArray<ReadonlyArray<RunEntry>>) => {
  const lanes: Array<Array<{ readonly slot: number; readonly entries: ReadonlyArray<RunEntry> }>> = [];
  let nextSlot = SLOTS_PER_LANE;
  for (const entries of columns) {
    const slots = blockSlots(entries.length);
    if (nextSlot + slots > SLOTS_PER_LANE) {
      lanes.push([]);
      nextSlot = 0;
    }
    lanes.at(-1)?.push({ slot: nextSlot, entries });
    nextSlot += slots;
  }

  const nodes: Array<EntryNode> = [];
  const frames: Array<EntryFrame> = [];
  const anchors = new Map<string, Anchor>();
  let laneTop = MARGIN;
  for (const lane of lanes) {
    const laneHeight = Math.max(...lane.map(({ entries }) => blockHeight(entries.length)));
    for (const { slot, entries } of lane) {
      const slots = blockSlots(entries.length);
      const height = blockHeight(entries.length);
      const left = MARGIN + slot * (NODE_W + COLUMN_GAP);
      const top = laneTop + (laneHeight - height) / 2;
      const frame =
        slots === 1
          ? undefined
          : {
              x: left - FRAME_PAD,
              y: top - FRAME_PAD,
              w: slots * NODE_W + (slots - 1) * COLUMN_GAP + 2 * FRAME_PAD,
              h: height + 2 * FRAME_PAD,
            };
      if (frame) frames.push(frame);
      entries.forEach((entry, index) => {
        const box = frame
          ? { x: left + (index % slots) * (NODE_W + COLUMN_GAP), y: top + Math.floor(index / slots) * (NODE_H + ROW_GAP) }
          : { x: left, y: top + index * (NODE_H + ROW_GAP) };
        const node = { entry, ...box, w: NODE_W, h: NODE_H };
        nodes.push(node);
        const { x, y, w, h } = frame ?? node;
        anchors.set(entry.name, { left: x, right: x + w, y: y + h / 2, laneTop });
      });
    }
    laneTop += laneHeight + LANE_GAP;
  }
  const slotsUsed = Math.max(...lanes.map((lane) => Math.max(...lane.map(({ slot, entries }) => slot + blockSlots(entries.length)))));
  return {
    nodes,
    frames,
    anchors,
    width: 2 * MARGIN + slotsUsed * NODE_W + (slotsUsed - 1) * COLUMN_GAP,
    height: laneTop - LANE_GAP + MARGIN,
  };
};

const line = (from: Anchor, to: Anchor): string => {
  if (from.laneTop === to.laneTop) {
    const middle = (from.right + to.left) / 2;
    return `M ${from.right} ${from.y} C ${middle} ${from.y}, ${middle} ${to.y}, ${to.left} ${to.y}`;
  }
  // Onto a later line: down between two columns, back through the space above that line, and in from the left.
  return `M ${from.right} ${from.y} H ${from.right + TURN} V ${to.laneTop - LANE_GAP / 2} H ${to.left - TURN} V ${to.y} H ${to.left}`;
};

/** Entries that follow the same several entries share one meeting point, so ten after ten is 20 lines, not 100. */
const drawPaths = (
  anchors: ReadonlyMap<string, Anchor>,
  before: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<string> => {
  const anchorsOf = (names: ReadonlyArray<string>): ReadonlyArray<Anchor> => {
    const found = names.flatMap((name) => anchors.get(name) ?? []);
    return [...new Map(found.map((anchor) => [`${anchor.left},${anchor.y}`, anchor])).values()];
  };
  const followers = new Map<string, { readonly from: ReadonlyArray<string>; readonly to: Array<string> }>();
  for (const [name, from] of before) {
    if (from.length === 0) continue;
    const key = JSON.stringify(from);
    const group = followers.get(key) ?? { from, to: [] };
    group.to.push(name);
    followers.set(key, group);
  }
  return [...followers.values()].flatMap(({ from, to }) => {
    const sources = anchorsOf(from);
    const targets = anchorsOf(to);
    const [first] = targets;
    if (first === undefined) return [];
    if (sources.length === 1 || targets.length === 1) {
      return sources.flatMap((source) => targets.map((target) => line(source, target)));
    }
    const x = first.left - TURN;
    const meeting = { left: x, right: x, y: mean(targets.map((target) => target.y)), laneTop: first.laneTop };
    return [...sources.map((source) => line(source, meeting)), ...targets.map((target) => line(meeting, target))];
  });
};

/** The graph of the entries a run has made so far, leaving out those it forgot. */
export const buildEntryGraph = (all: ReadonlyArray<RunEntry>): EntryGraph => {
  const entries = currentEntries(all);
  if (entries.length === 0) return { nodes: [], links: [], paths: [], frames: [], width: 0, height: 0 };
  const before = directlyBefore(entries);
  const { anchors, ...drawing } = place(intoColumns(entries, before));
  return {
    ...drawing,
    links: [...before].flatMap(([to, names]) => names.map((from) => ({ from, to }))),
    paths: [...new Set(drawPaths(anchors, before))],
  };
};
