import { describe, expect, it } from "vitest";
import { isSafeRunId } from "./run-id";

// "." and ".." passed the old [a-zA-Z0-9._-]{1,96} check, so a queued run could name the
// parent of its workspace folder or R2 prefix.
describe("isSafeRunId", () => {
  it("accepts generated and ordinary ids", () => {
    for (const id of ["run_abc123", "whrun_0f1e2d", "run_sched_1a2b", "batch-2026.12.21", "A".repeat(96)]) {
      expect(isSafeRunId(id), id).toBe(true);
    }
  });
  it("rejects dot segments, leading punctuation and bad characters", () => {
    for (const id of [".", "..", ".hidden", "-rf", "_x", "", "a/b", "a b", "A".repeat(97)]) {
      expect(isSafeRunId(id), id).toBe(false);
    }
  });
});
