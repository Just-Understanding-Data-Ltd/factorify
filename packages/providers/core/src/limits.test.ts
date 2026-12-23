import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { limitsFrom } from "./limits";
import { ProviderLimitSchema } from "./model";

const WEEK = 10_080;
const only = (said: Parameters<typeof limitsFrom>[0][number]) => limitsFrom([said])[0];

describe("the limits an agent tells of", () => {
  it("say what is left, by a name that every agent's limit of that length has", () => {
    expect(only({ periodMinutes: 300, usedPct: 25, resetsAt: "2027-03-01T12:00:00Z" })).toEqual({
      name: "5 hours",
      periodMinutes: 300,
      remainingPct: 75,
      resetsAt: "2027-03-01T12:00:00.000Z",
    });
    const named = (periodMinutes: number) => only({ periodMinutes, usedPct: 0 })?.name;
    expect([60, 90, 1440, 3 * 1440, WEEK, 30 * 1440].map(named)).toEqual(["1 hour", "90 minutes", "Daily", "3 days", "Weekly", "Monthly"]);
  });

  it("are as long as they are meant to be, for an agent that is a minute off", () => {
    expect([299, 10_079].map((periodMinutes) => only({ periodMinutes, usedPct: 0 }))).toMatchObject([
      { name: "5 hours", periodMinutes: 300 },
      { name: "Weekly", periodMinutes: WEEK },
    ]);
  });

  it("keep to what a percentage can be, to one decimal", () => {
    expect([-3, 12.345, 100, 112].map((usedPct) => only({ periodMinutes: WEEK, usedPct })?.remainingPct)).toEqual([100, 87.7, 0, 0]);
  });

  it("start again at no known time when the agent gives none, or one that is no time", () => {
    const restart = (resetsAt: string | number | null) => only({ periodMinutes: WEEK, usedPct: 0, resetsAt });
    for (const none of [null, "", "soon", 0, "1970-01-01T00:00:00Z", Infinity]) expect(restart(none)).not.toHaveProperty("resetsAt");
    expect(restart(Date.UTC(2027, 2, 1))?.resetsAt).toBe("2027-03-01T00:00:00.000Z");
  });

  it("leave out one that does not say how much is used, or of how long", () => {
    for (const usedPct of [null, undefined, Number.NaN]) expect(only({ periodMinutes: WEEK, usedPct })).toBeUndefined();
    for (const periodMinutes of [null, undefined, 0, -300, Infinity, 400 * 1440]) expect(only({ periodMinutes, usedPct: 1 })).toBeUndefined();
  });

  it("are all such that the control plane takes them", () => {
    const said = [{ periodMinutes: 366 * 1440, usedPct: -Infinity }, { periodMinutes: 3, usedPct: Infinity, resetsAt: Date.UTC(2027, 2, 1) }];
    expect(limitsFrom(said).filter(Schema.is(ProviderLimitSchema))).toHaveLength(2);
  });

  it("keep the models they are for", () => {
    const models = { label: "Opus", words: ["opus"] };
    expect(only({ periodMinutes: WEEK, usedPct: 40, models })).toEqual({ name: "Weekly", models, periodMinutes: WEEK, remainingPct: 60 });
  });
});
