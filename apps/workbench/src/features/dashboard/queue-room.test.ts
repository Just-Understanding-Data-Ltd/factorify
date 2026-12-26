import { expect, it } from "vitest";
import { queueText, slowedText, workerQueueText } from "./queue-room";

const queue = { running: 1, limit: 4, max_concurrency: 4, adapting: false, last_signal: null, spend_cap_millicents: null };

it("says what a queue does now, and how much it takes on", () => {
  expect(queueText(queue)).toBe("1 running. Up to 4 at once.");
  expect(queueText({ ...queue, queued: 3 })).toBe("1 running, 3 queued. Up to 4 at once.");
  expect(queueText({ ...queue, running: 0, queued: 3 })).toBe("3 queued. Up to 4 at once.");
  expect(queueText({ ...queue, running: 0, queued: 0, limit: 1, max_concurrency: 1 })).toBe("Nothing running. One at a time.");
});

it("says how far it may go back up while it takes on less, and what last lowered it", () => {
  const adapting = { ...queue, limit: 2, adapting: true };
  expect(queueText(adapting)).toBe("1 running. Up to 2 at once for now, and up to 4 when all goes well.");
  expect(queueText({ ...adapting, last_signal: "slow" })).toBe("1 running. Up to 2 at once for now, and up to 4 when all goes well. Last lowered by steps slower than usual.");
  expect(queueText({ ...queue, limit: 1 })).toBe("1 running. One at a time for now, and up to 4 when all goes well.");
});

it("leaves out what lowered it once, when that no longer counts", () => {
  expect(queueText({ ...queue, last_signal: "rate_limit" })).toBe("1 running. Up to 4 at once.");
  expect(queueText({ ...queue, adapting: true, last_signal: "rate_limit" })).toBe("1 running. Up to 4 at once.");
});

it("says what it may spend only where there is an end to that", () => {
  expect(queueText({ ...queue, spend_cap_millicents: 500_000 })).toBe("1 running. Up to 4 at once. Spends up to $5.00 a day (UTC).");
});

it("says why a queue was slowed, once enough identical failures came in a row", () => {
  const failing = { status: "active", max_concurrency: 4, consecutive_failures: 3, last_failure_sig: "render_timeout" };
  expect(slowedText(failing, 3)).toBe("Slowed to one run at a time: 3 runs in a row failed the same way (render_timeout). It speeds up again when a run passes or waits for a person.");
  expect(slowedText({ ...failing, last_failure_sig: null }, 3)).toContain("failed the same way. It speeds up");
  expect(slowedText(failing, 4)).toBeNull();
  // The control plane reads a threshold below one as one.
  expect(slowedText({ ...failing, consecutive_failures: 0 }, 0)).toBeNull();
  expect(slowedText({ ...failing, consecutive_failures: 1 }, 0)).toContain(": a run failed (render_timeout).");
  expect(slowedText({ ...failing, status: "paused" }, 3)).toBeNull();
  // It runs one at a time whether anything fails or not.
  expect(slowedText({ ...failing, max_concurrency: 1 }, 3)).toBeNull();
});

it("says of a worker's queue what its slots do, and why more can run than its limit", () => {
  const light = (limit: number) => workerQueueText({ limit, slots: 3, running: 2, waiting: 5 });
  expect(light(3)).toBe("2 running, 5 queued. Up to 3 at once.");
  expect(light(2)).toBe("2 running, 5 queued. Up to 2 at once for now, and up to 3 when all goes well.");
  expect(light(1)).toBe("2 running, 5 queued. One at a time for now, and up to 3 when all goes well. Over its limit until some finish.");
});
