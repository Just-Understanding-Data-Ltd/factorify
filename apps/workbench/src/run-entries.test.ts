import { describe, expect, it } from "vitest";
import { declaredStageIds } from "./domain/dag-layout";
import { currentEntries, doneAgainWith, entryDurationMs, entryInFocus, entrySignals, entryTimelineItems, forgottenEntries, outcomeText, pinnedWorkflow } from "./domain/run-entries";
import { describeWaits } from "./domain/run-waiting";
import { buildTimelineBars } from "./domain/workflow-history";
import { entry, worker, workflowRunData } from "./testing/fixtures";
import type { RunRow, WorkerRow } from "./domain/types";
import type { RunEntry } from "@tx-agent-kit/sdk/protocol";

const names = (entries: ReadonlyArray<RunEntry>) => entries.map(({ name }) => name);

describe("a typed workflow's entries", () => {
  it("tells a run of a typed workflow from one of JSON stages by its manifest", () => {
    expect(pinnedWorkflow('{"workflow":{"name":"article","version":2},"title":"x"}')).toEqual({ name: "article", version: 2 });
    for (const manifest of ["{}", "", "not json", '{"workflow":"article"}']) expect(pinnedWorkflow(manifest), manifest).toBeNull();
  });

  it("keeps the forgotten apart, and both in the order they started", () => {
    const entries = [entry("judge", 7, 8), entry("draft", 1, 2, { status: "forgotten" }), entry("draft", 5, 6)];
    expect(currentEntries(entries).map(({ startedSeq }) => startedSeq)).toEqual([5, 7]);
    expect(names(forgottenEntries(entries))).toEqual(["draft"]);
  });

  it("knows what going back to an entry does again: what started after it finished", () => {
    const [facts, long] = [entry("facts", 1, 4), entry("long", 2, 9)];
    const entries = [facts, long, entry("draft", 5, 6), entry("judge", 7, 8)];
    expect(names(doneAgainWith(entries, facts))).toEqual(["draft", "judge"]);
    expect(doneAgainWith(entries, long)).toEqual([]);
  });

  it("looks first at what the run is doing, then at what it waits for, then at the last thing it did", () => {
    const done = entry("facts", 1, 2);
    const waiting = entry("reply", 3, null, { kind: "signal", status: "waiting" });
    expect(entryInFocus([done, waiting, entry("draft", 4, null)])?.name).toBe("draft");
    expect(entryInFocus([done, waiting])?.name).toBe("reply");
    expect(entryInFocus([done])?.name).toBe("facts");
    expect(entryInFocus([])).toBeNull();
  });

  it("shows text as text, other output as JSON, and why an entry failed", () => {
    expect(outcomeText(entry("a", 1, 2, { outcome: { ok: true, value: "Hello" } }))).toBe("Hello");
    expect(outcomeText(entry("a", 1, 2, { outcome: { ok: true, value: { words: 3 } } }))).toBe('{"words":3}');
    expect(outcomeText(entry("a", 1, 2, { outcome: { ok: true, value: "" } }))).toBe('""');
    expect(outcomeText(entry("a", 1, 2, { outcome: { ok: false, error: { signature: "exit_1", message: "ffmpeg failed" } } }))).toBe("ffmpeg failed");
    expect(outcomeText(entry("a", 1, null))).toBeNull();
  });

  it("measures a wait, whose duration nobody reports, from its start to its end", () => {
    expect(entryDurationMs(entry("cooldown", 1, 4, { kind: "timer", durationMs: null }))).toBe(3000);
    expect(entryDurationMs(entry("draft", 1, 4, { durationMs: 2500 }))).toBe(2500);
    expect(entryDurationMs(entry("draft", 1, null))).toBeNull();
  });

  it("puts each entry on the timeline once, under its own name", () => {
    const bars = buildTimelineBars(entryTimelineItems([entry("draft-1", 1, 3), entry("draft-1", 0, 1, { status: "forgotten" }), entry("judge-1", 4, 5)]), false);
    expect(bars.map(({ label }) => label)).toEqual(["draft-1", "judge-1"]);
  });

  it("offers the signals the run waits for and, for a review, the finished entries", () => {
    const entries = [
      entry("draft", 1, 2),
      entry("check", 3, 4, { status: "failed", outcome: { ok: false, error: { signature: "bad", message: "bad" } } }),
      entry("approve", 5, null, { kind: "review", status: "waiting" }),
      entry("reply", 6, null, { kind: "signal", status: "waiting" }),
      entry("old", 0, 1, { status: "forgotten" }),
    ];
    expect(entrySignals(entries)).toEqual({ awaited: ["reply"], awaitsReview: true, rewindTo: ["draft", "check"] });
  });
});

describe("what a run waits for", () => {
  const waits = (
    entries: ReadonlyArray<RunEntry>,
    { run, workers = [worker("studio-1")] }: { readonly run: Partial<RunRow>; readonly workers?: ReadonlyArray<WorkerRow> },
  ) => {
    const data = workflowRunData(entries, { run, workers });
    return data.workflowRun ? describeWaits(data.run, data.workflowRun).map(({ text }) => text) : [];
  };

  it("names each wait in words", () => {
    const entries = [
      entry("draft", 1, 2),
      entry("approve", 3, null, { kind: "review", status: "waiting" }),
      entry("cooldown", 4, null, { kind: "timer", status: "waiting", wakeAt: "2026-12-21T10:30:00Z" }),
      entry("reply", 5, null, { kind: "signal", status: "waiting" }),
      entry("clip", 6, null, { kind: "child", status: "waiting", childRunId: "run_2" }),
    ];
    const [review, timer, signal, child, ...rest] = waits(entries, { run: { status: "sleeping" } });
    expect(review).toBe("A review: approve");
    expect(timer).toMatch(/^The timer cooldown, until \w+ .*\d+:30:00/);
    expect(signal).toBe("The signal reply");
    expect(child).toBe("The child run clip (run_2)");
    expect(rest).toEqual([]);
  });

  it("names the capabilities the next step needs, and who has them", () => {
    const run = { status: "queued", required_capabilities: '["gpu","ffmpeg"]' };
    const gpu = worker("studio-2", { capabilities_json: '["gpu","ffmpeg","agent"]' });
    expect(waits([], { run })).toEqual(["A worker with gpu and ffmpeg, and none is online"]);
    expect(waits([], { run, workers: [worker("studio-1"), gpu] })).toEqual(["A worker with gpu and ffmpeg: studio-2"]);
    expect(waits([], { run, workers: [worker("studio-1"), { ...gpu, workflows: [] }] })).toEqual(["A worker with gpu and ffmpeg, and none is online"]);
  });

  it("says when no online worker runs the workflow at its version", () => {
    const run = { status: "queued" };
    expect(waits([], { run })).toEqual([]);
    for (const workers of [[], [worker("a", { status: "offline" })], [worker("a", { workflows: ["article@2"] })], [worker("a", { workflows: null })]]) {
      expect(waits([], { run, workers })).toEqual(["No online worker runs article@1"]);
    }
    expect(waits([], { run: { ...run, required_capabilities: '["gpu"]' }, workers: [] })).toEqual([
      "No online worker runs article@1, and the next step needs gpu",
    ]);
  });

  it("shows a running run's waits but no missing worker, and nothing once it is over", () => {
    const reply = entry("reply", 1, null, { kind: "signal", status: "waiting" });
    expect(waits([reply], { run: { status: "running" }, workers: [] })).toEqual(["The signal reply"]);
    for (const status of ["passed", "failed", "cancelled"]) expect(waits([reply], { run: { status }, workers: [] }), status).toEqual([]);
  });
});

describe("a factory's stages", () => {
  it("are those it declares, and none are made up", () => {
    expect(declaredStageIds('[{"id":"draft"},{"kind":"eval"}]')).toEqual(["draft", "stage-2"]);
    expect(declaredStageIds("[]")).toEqual([]);
  });
});
