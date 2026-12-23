import { describe, expect, it } from "vitest";
import { scheduleTriggerToast, webhookTestToast } from "./action-outcome";

describe("trigger and test outcomes", () => {
  // Run now and Send a test showed a green success toast for every 200, including a skipped
  // schedule (nothing enqueued) and a paused webhook.
  it("only reports success when a run was enqueued", () => {
    expect(scheduleTriggerToast("Daily", { outcome: "triggered", createdRunIds: ["r1", "r2"] })).toEqual({
      tone: "success",
      message: '"Daily" started 2 runs',
    });
    for (const outcome of ["skipped", "buffered", "duplicate"]) {
      expect(scheduleTriggerToast("Daily", { outcome, createdRunIds: [] }).tone, outcome).toBe("warning");
    }
    expect(scheduleTriggerToast("Daily", { outcome: "skipped", createdRunIds: [] }).message).toBe('"Daily" started nothing: its last run is still going');
    expect(webhookTestToast({ status: "enqueued", detail: "Enqueued run r1" })).toEqual({ tone: "success", message: "Enqueued run r1" });
    expect(webhookTestToast({ status: "disabled", detail: "Webhook trigger is paused" })).toEqual({
      tone: "warning",
      message: "Webhook trigger is paused",
    });
  });
});
