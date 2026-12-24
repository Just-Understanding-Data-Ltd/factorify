import { Option, Result, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { everyMs, type LearnFrom, measuredLearning, type RewardFormula, SupervisorSchema } from "./factory-settings";

const formula: RewardFormula = { scoreWeight: 0, metrics: [{ metric: "views", weight: 1, fullMarkAt: 1_000 }] };
const learning = (reward: RewardFormula | undefined, learnFrom?: LearnFrom) => measuredLearning({ agents: ["writer"], ...(learnFrom ? { learnFrom } : {}) }, reward);

describe("how proposals learn from a factory's reward", () => {
  it("is not at all, unless the factory asks for it", () => {
    expect(learning(formula)).toEqual(Result.succeed(undefined));
  });

  it("fills in what the factory leaves out", () => {
    expect(learning(formula, { by: "reward" })).toEqual(Result.succeed({ formula, minRuns: 20, worst: 0.25, best: 0.25 }));
    expect(learning(formula, { by: "reward", minRuns: 4, best: 0.5 })).toEqual(Result.succeed({ formula, minRuns: 4, worst: 0.25, best: 0.5 }));
  });

  it("cannot be done with a reward that no metric counts for", () => {
    const why = Result.fail("sets improve.learnFrom, but its reward has no metrics");
    expect(learning(undefined, { by: "reward" })).toEqual(why);
    expect(learning({ scoreWeight: 1, metrics: [] }, { by: "reward" })).toEqual(why);
  });
});

describe("a factory's supervisor", () => {
  const decode = Schema.decodeUnknownOption(SupervisorSchema);
  const looksEvery = (every: string | number) => Option.map(decode({ agent: { name: "supervisor" }, every, prompt: "Look at the new articles." }), (supervisor) => everyMs(supervisor.every));

  it("looks as often as it says, with the unit written out", () => {
    const minute = 60_000;
    expect(["1 minute", "30 minutes", "1.5 hours", "1 day"].map(looksEvery)).toEqual([1, 30, 90, 1440].map((minutes) => Option.some(minutes * minute)));
    expect([5, "5", "five minutes", "30 seconds", "minutes"].map(looksEvery)).toEqual(Array.from({ length: 5 }, () => Option.none()));
  });

  it("looks once a minute at most, and once in 30 days at least", () => {
    expect(["0 minutes", "0.5 minutes", "-5 minutes", "31 days", "1e300 days"].map(looksEvery)).toEqual(Array.from({ length: 5 }, () => Option.none()));
    expect(looksEvery("30 days")).toEqual(Option.some(30 * 86_400_000));
  });

  it("needs an agent and something to look at", () => {
    expect(decode({ every: "1 hour", prompt: "Look." })).toEqual(Option.none());
    expect(decode({ agent: { name: "supervisor" }, every: "1 hour", prompt: "" })).toEqual(Option.none());
  });
});
