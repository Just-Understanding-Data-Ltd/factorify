import { expect, it } from "vitest";
import { queueRoomText, slowedText } from "./queue-room";

const queue = { running: 1, limit: 4, max_concurrency: 4, adapting: false, last_signal: null };

it("counts what runs against the maximum while limits do not adapt, and leaves out what an old signal said", () => {
  expect(queueRoomText(queue)).toBe("running 1/4");
  expect(queueRoomText({ ...queue, last_signal: "rate_limit" })).toBe("running 1/4");
});

it("says that a limit adapts, how far, and what last lowered it", () => {
  const adapting = { ...queue, limit: 2, adapting: true };
  expect(queueRoomText(adapting)).toBe("running 1/2 · limit adapts, up to 4");
  expect(queueRoomText({ ...adapting, last_signal: "slow" })).toBe("running 1/2 · limit adapts, up to 4 · last lowered by steps slower than usual");
});

it("says why a queue was slowed, once enough identical failures came in a row", () => {
  const failing = { status: "active", max_concurrency: 4, consecutive_failures: 3, last_failure_sig: "render_timeout" };
  expect(slowedText(failing, 3)).toBe("Slowed to one run at a time: 3 runs in a row failed the same way (render_timeout). It speeds up again when a run passes.");
  expect(slowedText({ ...failing, last_failure_sig: null }, 3)).toContain("failed the same way. It speeds up");
  expect(slowedText(failing, 4)).toBeNull();
  // The control plane reads a threshold below one as one.
  expect(slowedText({ ...failing, consecutive_failures: 0 }, 0)).toBeNull();
  expect(slowedText({ ...failing, consecutive_failures: 1 }, 0)).toContain(": a run failed (render_timeout).");
  expect(slowedText({ ...failing, status: "paused" }, 3)).toBeNull();
  // It runs one at a time whether anything fails or not.
  expect(slowedText({ ...failing, max_concurrency: 1 }, 3)).toBeNull();
});
