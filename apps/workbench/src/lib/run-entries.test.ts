import { describe, expect, it } from "vitest";
import { currentEntries, doneAgainWith, entryDurationMs, entryInFocus, entrySignals, forgottenEntries, outcomeText, pinnedWorkflow } from "./run-entries";
import { entry } from "../testing/fixtures";
import type { RunEntry } from "@factorify/sdk/protocol";

const names = (entries: ReadonlyArray<RunEntry>) => entries.map(({ name }) => name);

describe("a typed workflow's entries", () => {
  it("tells a run of a workflow from one made before them by its manifest", () => {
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
    expect(names(doneAgainWith(entries, facts, "waiting-human-review"))).toEqual(["draft", "judge"]);
    expect(doneAgainWith(entries, long, "waiting-human-review")).toEqual([]);
  });

  // The page left these out, though a step that is tried again is paid for again.
  // @spec INV-WF-020
  it("knows that a run that ended without passing also tries again what failed, whenever that was", () => {
    const [music, caption] = [entry("music", 1, 2, { status: "failed" }), entry("caption", 5, 6)];
    const entries = [music, entry("cut", 3, 4), caption];
    for (const status of ["failed", "rejected", "cancelled", "timed_out"]) expect(names(doneAgainWith(entries, caption, status)), status).toEqual(["music"]);
    for (const status of ["passed", "waiting-human-review", "queued"]) expect(doneAgainWith(entries, caption, status), status).toEqual([]);
    expect(names(doneAgainWith(entries, music, "failed"))).toEqual(["cut", "caption"]);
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
