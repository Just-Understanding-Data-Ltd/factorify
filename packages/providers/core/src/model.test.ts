import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { turnFailure } from "./failure";
import { modelsPerInstance } from "./instance";
import { checkSettings, type OptionDescriptor, type ProviderModel, reasoningOption, settingsFor, type WantedSettings } from "./model";

const thinking = reasoningOption("thinking", "Thinking", [{ id: "off" }, { id: "low" }, { id: "high" }]);
const fast: OptionDescriptor = { id: "fast", label: "Fast", type: "boolean" };
const refusal = <A>(effect: Effect.Effect<A, { readonly message: string }>) =>
  Effect.runSync(Effect.result(effect).pipe(Effect.map((ended) => (Result.isFailure(ended) ? ended.failure.message : "accepted"))));

describe("the settings of a turn", () => {
  const check = (wanted: WantedSettings) => checkSettings('X\'s model "m"', [thinking, fast], wanted);

  it("are named by their descriptors, with the reasoning level under the name its agent has for it", () => {
    expect(Effect.runSync(check({ reasoning: "high", options: { fast: true } }))).toEqual({ thinking: "high", fast: true });
    expect(Effect.runSync(check({ reasoning: "none" }))).toEqual({ thinking: "off" });
    expect(Effect.runSync(check({ reasoning: "low", options: { thinking: "low" } }))).toEqual({ thinking: "low" });
  });

  it("are refused with what is accepted, never changed", () => {
    expect(refusal(check({ reasoning: "max" }))).toBe('X\'s model "m" does not take the reasoning level "max". It takes: off, low, high');
    expect(refusal(check({ options: { speed: "2x" } }))).toBe('X\'s model "m" has no option "speed". It has: thinking, fast');
    expect(refusal(check({ options: { fast: "true" } }))).toBe('X\'s model "m" does not take "true" for "fast". It takes: true, false');
    expect(refusal(check({ options: { constructor: "x" } }))).toContain('no option "constructor"');
    expect(refusal(check({ reasoning: "low", options: { thinking: "high" } }))).toContain("different things");
    expect(refusal(checkSettings("X", [fast], { reasoning: "low" }))).toBe("X does not let its reasoning be set");
  });
});

describe("the settings of a model that is not listed", () => {
  const models: ReadonlyArray<ProviderModel> = [{ id: "silent", label: "Silent" }, { id: "plain", label: "Plain", options: [] }];
  const settle = (model: string | undefined, fallbackOptions?: ReadonlyArray<OptionDescriptor>, listed = Effect.succeed(models)) =>
    refusal(settingsFor({ displayName: "X", models: listed, fallbackOptions }, model, { reasoning: "high" }));

  it("are the provider's fallback, or none", () => {
    expect(settle("new", [thinking])).toBe("accepted");
    expect(settle("silent", [thinking])).toBe("accepted");
    // It says it has none, which the fallback must not overrule.
    expect(settle("plain", [thinking])).toContain("does not let its reasoning be set");
    expect(settle("new")).toContain("choose one of: silent, plain");
    expect(settle(undefined)).toContain("name one to choose its settings");
  });

  it("wait for a list that could not be read, unless there is a fallback", () => {
    const broken = Effect.fail(turnFailure("crashed", "no list today"));
    expect(refusal(settingsFor({ displayName: "X", models: broken }, "new", { reasoning: "high" }))).toBe("no list today");
    expect(refusal(settingsFor({ displayName: "X", models: broken, fallbackOptions: [thinking] }, "new", { reasoning: "high" }))).toBe("accepted");
    expect(refusal(settingsFor({ displayName: "X", models: broken }, "new", { options: {} }))).toBe("accepted");
  });
});

describe("the models of an instance", () => {
  it("are asked for once in ten minutes, apart for each instance, and again while there are none", async () => {
    const asked: Array<string | undefined> = [];
    const models = modelsPerInstance(({ setup }) =>
      Effect.sync(() => {
        asked.push(setup.homePath);
        return setup.homePath === "/empty" ? [] : [{ id: "m", label: "M" }];
      }),
    );
    const of = (homePath: string) => models({ setup: { homePath }, host: { env: {}, home: "/h", isolatedHome: "/i" } });
    await Effect.runPromise(
      Effect.gen(function* () {
        for (const home of ["/a", "/b", "/a", "/empty", "/empty"]) yield* of(home);
        expect(asked).toEqual(["/a", "/b", "/empty", "/empty"]);
        yield* TestClock.adjust("11 minutes");
        yield* of("/a");
        expect(asked.at(-1)).toBe("/a");
        expect(asked).toHaveLength(5);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
});
