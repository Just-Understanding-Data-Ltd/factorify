import { describe, expect, it } from "vitest";
import { buildEntryGraph, type EntryGraph } from "./domain/entry-graph";
import { atOnce, entry, inTurn } from "./testing/fixtures";

const links = (graph: EntryGraph) => graph.links.map(({ from, to }) => `${from} > ${to}`).sort();
const node = (graph: EntryGraph, name: string) => {
  const found = graph.nodes.find((other) => other.entry.name === name);
  if (!found) throw new Error(`no node ${name}`);
  return found;
};

const expectNothingOverlaps = ({ nodes, width, height }: EntryGraph) => {
  for (const [index, a] of nodes.entries()) {
    expect(a.x >= 0 && a.y >= 0 && a.x + a.w <= width && a.y + a.h <= height, `${a.entry.name} is inside`).toBe(true);
    for (const b of nodes.slice(index + 1)) {
      const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
      expect(apart, `${a.entry.name} and ${b.entry.name}`).toBe(true);
    }
  }
};

describe("the graph of a typed workflow's run", () => {
  it("is empty before the run has started anything, and one node after its first entry", () => {
    expect(buildEntryGraph([])).toMatchObject({ nodes: [], paths: [], width: 0 });
    const one = buildEntryGraph([entry("research", 1, null)]);
    expect(one.nodes.map((found) => found.entry.name)).toEqual(["research"]);
    expect(one.links).toEqual([]);
    expectNothingOverlaps(one);
  });

  it("puts what ran at the same time in one column, and what followed after it", () => {
    const graph = buildEntryGraph([entry("research", 1, 2), entry("draft-1", 3, 7), entry("draft-2", 4, 6), entry("draft-3", 5, 8), entry("judge", 9, null)]);
    const [research, one, two, three, judge] = ["research", "draft-1", "draft-2", "draft-3", "judge"].map((name) => node(graph, name).x);
    expect([two, three]).toEqual([one, one]);
    expect(research).toBeLessThan(one ?? 0);
    expect(judge).toBeGreaterThan(one ?? 0);
    expect(links(graph)).toEqual([
      "draft-1 > judge",
      "draft-2 > judge",
      "draft-3 > judge",
      "research > draft-1",
      "research > draft-2",
      "research > draft-3",
    ]);
  });

  it("leaves out a link that others already imply", () => {
    const rounds = ["draft-1", "judge-1", "draft-2", "judge-2", "draft-3", "judge-3"].map((name, index) => entry(name, index * 2 + 1, index * 2 + 2));
    expect(links(buildEntryGraph(rounds))).toEqual([
      "draft-1 > judge-1",
      "draft-2 > judge-2",
      "draft-3 > judge-3",
      "judge-1 > draft-2",
      "judge-2 > draft-3",
    ]);
  });

  it("follows branches that go on at their own pace", () => {
    // One long step beside a chain of two, then a step that waited for both.
    const graph = buildEntryGraph([entry("long", 1, 8), entry("a", 2, 3), entry("b", 4, 5), entry("join", 9, null)]);
    expect(links(graph)).toEqual(["a > b", "b > join", "long > join"]);
    expect(node(graph, "long").x).toBe(node(graph, "a").x);
    expect(node(graph, "join").x).toBeGreaterThan(node(graph, "b").x);
  });

  it("does not follow an entry that is still going on, or one the run forgot", () => {
    const graph = buildEntryGraph([
      entry("draft", 1, 2, { status: "forgotten" }),
      entry("ask", 3, null, { kind: "signal", status: "waiting" }),
      entry("draft", 4, 5),
    ]);
    expect(graph.nodes.map((found) => found.entry.startedSeq)).toEqual([3, 4]);
    expect(graph.links).toEqual([]);
  });

  it("keeps an entry that started and finished at the same count", () => {
    expect(links(buildEntryGraph([entry("draft", 1, 2), entry("approve", 3, 3), entry("render", 4, null)]))).toEqual([
      "approve > render",
      "draft > approve",
    ]);
  });

  it("does not depend on the order the entries come in", () => {
    const entries = [entry("a", 1, 2), ...atOnce("b", 3, 2), entry("c", 9, null)];
    expect(buildEntryGraph([...entries].reverse())).toEqual(buildEntryGraph(entries));
  });

  it("draws ten entries after ten others as twenty lines that meet, not a hundred", () => {
    const graph = buildEntryGraph([...atOnce("a", 5, 0), ...atOnce("b", 5, 10)]);
    expect(graph.links).toHaveLength(25);
    expect(graph.paths).toHaveLength(10);
  });

  it("stays no wider than a page and overlaps nothing for 10 and 100 entries, in turn or at once", () => {
    for (const entries of [
      inTurn(10),
      inTurn(100),
      [entry("start", 1, 2), ...atOnce("part", 10, 2), entry("end", 30, null)],
      [entry("start", 1, 2), ...atOnce("part", 100, 2), entry("end", 300, null)],
      [...atOnce("a", 50, 0), ...atOnce("b", 50, 100)],
    ]) {
      const graph = buildEntryGraph(entries);
      expect(graph.nodes).toHaveLength(entries.length);
      expect(graph.width).toBeLessThanOrEqual(1200);
      expect(graph.height).toBeLessThanOrEqual(2500);
      expect(graph.paths.length).toBeLessThanOrEqual(110);
      expectNothingOverlaps(graph);
    }
  });

  it("reads like lines of text: a later entry is never above, or left on the same line", () => {
    const { nodes } = buildEntryGraph(inTurn(100));
    for (const [index, next] of nodes.slice(1).entries()) {
      const previous = nodes[index];
      if (previous) expect(next.y > previous.y || (next.y === previous.y && next.x > previous.x)).toBe(true);
    }
  });
});
