import { describe, expect, it } from "vitest";
import { failureLine } from "./stream-line";
import { makeTurnLog } from "./turn-log";

describe("what a turn has said", () => {
  const log = () => makeTurnLog(() => undefined);
  const limited = failureLine("turn_1", 1, "Reconnecting: 429 Too many requests");

  // A trouble the agent got over by itself failed the turn, which was then paid for again.
  it("is no failure once an answer follows the error", () => {
    const turn = log();
    turn.add({ ...limited, turnFailed: true });
    turn.add({ finalAssistantText: "Done", events: [] });
    expect(turn.error()).toEqual({ message: "", rateLimited: false, turnFailed: false });
  });

  it("is a failure when the error comes last", () => {
    const turn = log();
    turn.add({ finalAssistantText: "Let me look", events: [] });
    turn.add(limited);
    expect(turn.error()).toMatchObject({ rateLimited: true });
    expect(turn.answer()).toBe("Let me look");
  });
});
