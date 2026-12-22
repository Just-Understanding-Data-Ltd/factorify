import { expect, it } from "vitest";
import { queueRoomText } from "./domain/queue-room";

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
