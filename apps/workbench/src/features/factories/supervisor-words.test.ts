import { describe, expect, it } from "vitest";
import type { Supervision } from "../../lib/types";
import { supervision } from "../../testing/fixtures";
import { launchInWords, settingsInWords, standingInWords } from "./supervisor-words";

const now = Date.parse("2026-12-23T03:20:00Z");
const standing = (over: Partial<Supervision>, at: number | null = now) => {
  const { title, text } = standingInWords(supervision(over), at);
  return `${title}. ${text}`;
};

describe("how a supervisor stands", () => {
  it("is when it looks next, and why it did not come before", () => {
    expect(standing({})).toBe("Looks again in 20 minutes. It is away until then, unless you ask it to look now.");
    expect(standing({ notStarted: "Nothing is new since the last look" })).toBe("Looks again in 20 minutes. It was not started the last time. Nothing is new since the last look.");
    expect(standing({ nextLookAt: "2026-12-23T03:19:00Z" })).toMatch(/^About to look\./);
    expect(standing({ nextLookAt: null })).toBe("Not here yet. It takes its place within a minute.");
    expect(standing({}, null)).toMatch(/^Looks again Dec 23/);
  });

  it("is what it does while it is at work, also when it is turned off", () => {
    expect(standing({ doing: "Step look-2 has run for 4 minutes." })).toBe("At work. Step look-2 has run for 4 minutes.");
    expect(standing({ doing: "Step look-2 has run for 4 minutes.", isOn: false })).toMatch(/^At work\./);
    expect(standing({ doing: "Step look-2 has run for 4 minutes.", isEnding: true })).toBe("Ending. It was ended, and is gone as soon as its worker hears of it.");
    const sleeping = { runId: "run_1", status: "sleeping", startedAt: "2026-12-23T03:10:00Z", endedAt: null, costMillicents: 0, looks: [] };
    expect(standing({ doing: "It sleeps until its timer is due.", launches: [sleeping], nextLookAt: "2026-12-23T03:22:00Z" })).toBe("Looks again in 2 minutes. It is not done yet: it waits to see how what it set going turns out.");
    expect(standing({ isOn: false, nextLookAt: null })).toBe("Turned off. It only comes when you ask it to look.");
    const stopped = { by: "supervisor", reason: "Two outfits", at: "2026-12-23T03:00:00Z", changed: null, trialRunId: null } as const;
    expect(standing({ isOn: false, nextLookAt: null, stopped })).toBe("Turned off. It had stopped the factory, which stays so until you start it, or ask the supervisor to look.");
    expect(standing({ isOn: false, nextLookAt: null, stopped: { ...stopped, by: "operator" } })).toBe("Turned off. It only comes when you ask it to look.");
  });
});

it("says how it is set", () => {
  const { settings } = supervision();
  if (settings === null) throw new Error("the fixture has settings");
  expect(settingsInWords(settings)).toBe("Looks every 30 minutes, with Claude Code, opus. It may stop the factory, change its code and start it again, with at most 3 changes for one problem.");
  expect(settingsInWords({ ...settings, every: "1 hour", agent: { name: "s", reasoning: "high" }, tries: 1, test: "pnpm test" })).toBe(
    'Looks every hour, with Claude Code, high reasoning. It may stop the factory, change its code and start it again, with at most 1 change for one problem, each once "pnpm test" has passed.',
  );
  expect(settingsInWords({ ...settings, agent: { name: "s", instanceId: "claude-work" }, may: "stop" })).toBe("Looks every 30 minutes, with claude-work. It may stop the factory, and leaves it to you to start it again.");
  expect(settingsInWords({ ...settings, may: "tell" })).toMatch(/It only tells you what it finds\.$/);
});

it("says how a launch went, how long it took and what it cost", () => {
  const launch = { runId: "run_1", status: "passed", startedAt: "2026-12-23T03:00:00Z", endedAt: "2026-12-23T03:12:30Z", costMillicents: 42_000, looks: [] };
  expect(launchInWords(launch)).toBe("Done after 12m 30s, $0.42");
  expect(launchInWords({ ...launch, status: "running", endedAt: null, costMillicents: 0 })).toBe("Under way");
  expect(launchInWords({ ...launch, status: "cancelled", costMillicents: 0 })).toBe("Ended early after 12m 30s");
  expect(launchInWords({ ...launch, status: "failed", costMillicents: 0 })).toBe("Broke off after 12m 30s");
});
