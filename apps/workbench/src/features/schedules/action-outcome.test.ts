import { describe, expect, it } from "vitest";
import { scheduleTriggerToast } from "./action-outcome";

describe("what comes of running a schedule now", () => {
  // "Run now" showed a green success toast for every 200, also for a schedule that was skipped and started nothing.
  it("only reports success when a run was enqueued", () => {
    expect(scheduleTriggerToast("Daily", { outcome: "triggered", createdRunIds: ["r1", "r2"] })).toEqual({
      tone: "success",
      message: '"Daily" started 2 runs',
    });
    for (const outcome of ["skipped", "buffered", "duplicate"]) {
      expect(scheduleTriggerToast("Daily", { outcome, createdRunIds: [] }).tone, outcome).toBe("warning");
    }
    expect(scheduleTriggerToast("Daily", { outcome: "skipped", createdRunIds: [] }).message).toBe('"Daily" started nothing: its last run is still going');
  });
});
