import { describe, expect, it } from "vitest";
import { currentStep, floorCounts, spanStatus } from "./run-status";

// The Factory Floor counted runs in 'awaiting_approval' as waiting and the Workflows page
// offered it as a filter, but a factory run waiting for a human is 'waiting-human-review', so
// the waiting count was always 0 and the filter always empty.
it("counts and filters runs by the statuses the control plane writes", () => {
  expect(
    floorCounts([{ status: "waiting-human-review" }, { status: "queued" }, { status: "passed" }]),
  ).toEqual({ queued: 1, running: 0, waiting: 1, shipped: 1, failed: 0 });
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
