import { describe, expect, it } from "vitest";
import { RUN_STATUSES } from "@factorify/application/control-plane/schemas";
import { currentStep, floorCounts, spanStatus, statusWords, stepWords, workedMs } from "./run-status";

// The Factory Floor counted runs in 'awaiting_approval' as waiting and the Workflows page
// offered it as a filter, but a factory run waiting for a human is 'waiting-human-review', so
// the waiting count was always 0 and the filter always empty.
it("counts and filters runs by the statuses the control plane writes", () => {
  expect(
    floorCounts([{ status: "waiting-human-review" }, { status: "queued" }, { status: "passed" }]),
  ).toEqual({ queued: 1, running: 0, waiting: 1, shipped: 1, failed: 0 });
});

it("says in words how a run stands, and each status in other words", () => {
  expect(["waiting-human-review", "timed_out", "sent back", "passed"].map(statusWords)).toEqual(["waiting for review", "timed out", "sent back", "passed"]);
  expect(new Set(RUN_STATUSES.map(statusWords)).size).toBe(RUN_STATUSES.length);
});

describe("a step's state from its span", () => {
  it("reads the control plane's ok and error, and never shows a failed step as running", () => {
    expect(["ok", "passed", "error", "failed", "started"].map(spanStatus)).toEqual([
      "completed",
      "completed",
      "failed",
      "failed",
      "running",
    ]);
  });
});

describe("where a run is, in a list", () => {
  it("is its step, and nothing before the first one", () => {
    expect(["draft-1", "approve", "", "queued"].map((current_stage) => currentStep({ current_stage }))).toEqual(["draft-1", "approve", null, null]);
  });
});

describe("how far a run has come", () => {
  const at = { current_stage: "voice" };

  it("is its step's place among as many as the last good run of its factory took", () => {
    expect(stepWords({ ...at, step_count: 3, usual_step_count: 7 })).toBe("Step 3 of 7: voice");
  });

  it("is only the step's place in a run that takes more, and in a factory's first one", () => {
    expect([8, 3].map((step_count, index) => stepWords({ ...at, step_count, usual_step_count: [7, null][index] ?? null }))).toEqual(["Step 8: voice", "Step 3: voice"]);
  });

  it("is only the step's name from an older control plane, and nothing before the first step", () => {
    expect([stepWords(at), stepWords({ current_stage: "", step_count: 0, usual_step_count: 7 })]).toEqual(["voice", null]);
  });
});

describe("how long a run was worked on", () => {
  const now = Date.parse("2026-12-21T08:00:00Z");

  it("grows while a worker has it, and stands still while it waits", () => {
    expect(workedMs({ worked_ms: 60_000, working_since: "2026-12-21T07:59:00Z" }, now)).toBe(120_000);
    expect(workedMs({ worked_ms: null, working_since: "2026-12-21T07:59:00Z" }, now)).toBe(60_000);
    expect(workedMs({ worked_ms: 60_000, working_since: null }, now)).toBe(60_000);
  });

  it("is never less than what was counted, whatever this computer's clock says", () => {
    expect(workedMs({ worked_ms: 60_000, working_since: "2026-12-21T08:00:03Z" }, now)).toBe(60_000);
  });

  it("is nothing before a worker has taken it up, and from a control plane that does not say", () => {
    expect([workedMs({ worked_ms: null, working_since: null }, now), workedMs({}, now)]).toEqual([null, null]);
  });
});
