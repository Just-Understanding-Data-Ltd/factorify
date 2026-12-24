import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { turnFailure } from "./failure";
import { modelsPerInstance } from "./instance";
import { checkSettings, countsTowards, type OptionDescriptor, type ProviderLimit, type ProviderModel, reasoningOption, settingsFor, type WantedSettings } from "./model";

const thinking = reasoningOption("thinking", "Thinking", [{ id: "off" }, { id: "low" }, { id: "high" }]);
const fast: OptionDescriptor = { id: "fast", label: "Fast", type: "boolean" };
const refusal = <A>(effect: Effect.Effect<A, { readonly message: string }>) =>
  Effect.match(effect, { onFailure: ({ message }) => message, onSuccess: () => "accepted" });

describe("the settings of a turn", () => {
  const check = (wanted: WantedSettings) => checkSettings('X\'s model "m"', [thinking, fast], wanted);

  it.effect("are named by their descriptors, with the reasoning level under the name its agent has for it", () => Effect.gen(function* () {
    expect(yield* check({ reasoning: "high", options: { fast: true } })).toEqual({ thinking: "high", fast: true });
    expect(yield* check({ reasoning: "none" })).toEqual({ thinking: "off" });
    expect(yield* check({ reasoning: "low", options: { thinking: "low" } })).toEqual({ thinking: "low" });
  }));

  it.effect("are refused with what is accepted, never changed", () => Effect.gen(function* () {
    expect(yield* refusal(check({ reasoning: "max" }))).toBe('X\'s model "m" does not take the reasoning level "max". It takes: off, low, high');
    expect(yield* refusal(check({ options: { speed: "2x" } }))).toBe('X\'s model "m" has no option "speed". It has: thinking, fast');
    expect(yield* refusal(check({ options: { fast: "true" } }))).toBe('X\'s model "m" does not take "true" for "fast". It takes: true, false');
    expect(yield* refusal(check({ options: { constructor: "x" } }))).toContain('no option "constructor"');
    expect(yield* refusal(check({ reasoning: "low", options: { thinking: "high" } }))).toContain("different things");
    expect(yield* refusal(checkSettings("X", [fast], { reasoning: "low" }))).toBe("X does not let its reasoning be set");
  }));
});

describe("the settings of a model that is not listed", () => {
  const models: ReadonlyArray<ProviderModel> = [{ id: "silent", label: "Silent" }, { id: "plain", label: "Plain", options: [] }];
  const settle = (model: string | undefined, fallbackOptions?: ReadonlyArray<OptionDescriptor>, listed = Effect.succeed(models)) =>
    refusal(settingsFor({ displayName: "X", models: listed, fallbackOptions }, model, { reasoning: "high" }));

  it.effect("are the provider's fallback, or none", () => Effect.gen(function* () {
    expect(yield* settle("new", [thinking])).toBe("accepted");
    expect(yield* settle("silent", [thinking])).toBe("accepted");
    // It says it has none, which the fallback must not overrule.
    expect(yield* settle("plain", [thinking])).toContain("does not let its reasoning be set");
    expect(yield* settle("new")).toContain("choose one of: silent, plain");
    expect(yield* settle(undefined)).toContain("name one to choose its settings");
  }));

  it.effect("wait for a list that could not be read, unless there is a fallback", () => Effect.gen(function* () {
    const broken = Effect.fail(turnFailure("crashed", "no list today"));
    expect(yield* refusal(settingsFor({ displayName: "X", models: broken }, "new", { reasoning: "high" }))).toBe("no list today");
    expect(yield* refusal(settingsFor({ displayName: "X", models: broken, fallbackOptions: [thinking] }, "new", { reasoning: "high" }))).toBe("accepted");
    expect(yield* refusal(settingsFor({ displayName: "X", models: broken }, "new", { options: {} }))).toBe("accepted");
  }));
});

describe("the limits that a model uses up", () => {
  const offered: ReadonlyArray<ProviderModel> = [
    { id: "sonnet", label: "Sonnet", aliases: ["claude-sonnet-9"], isDefault: true },
    { id: "opus", label: "Opus", aliases: ["claude-opus-9"] },
  ];
  const limit = (models?: ProviderLimit["models"]): ProviderLimit => ({ name: "Weekly", periodMinutes: 10_080, remainingPct: 50, ...(models ? { models } : {}) });
  const countedFor = (words: ReadonlyArray<string>, isUsual?: true) => {
    const some = limit({ label: "Some", words, ...(isUsual ? { isUsual } : {}) });
    return (model: string | undefined, models = offered) => countsTowards(some, model, models);
  };

  it("are all of them when a limit names no models", () => {
    expect(["opus", undefined, "a-model-from-tomorrow"].map((model) => countsTowards(limit(), model, []))).toEqual([true, true, true]);
  });

  it("are those whose words begin a word of its id, or of another name it has", () => {
    const opus = countedFor(["opus"]);
    expect(["opus", "claude-opus-9", "Opus 9", "claude-cli:opus", "sonnet", "octopus"].map((model) => opus(model))).toEqual([true, true, true, true, false, false]);
    expect(countedFor(["Opus 9"])("opus")).toBe(true);
    expect(countedFor(["Opus 8"])("opus")).toBe(false);
    const others = countedFor(["claude", "gpt"]);
    expect(["claude-opus-9-high", "gpt5.4", "gemini-9-pro"].map((model) => others(model, []))).toEqual([true, true, false]);
    // Not a word at all.
    expect(countedFor(["", "+"])("opus")).toBe(false);
  });

  it("are those of the usual model for a turn that names none", () => {
    for (const none of [undefined, "", "auto", "Default", "claude-cli:auto"]) {
      expect(countedFor(["sonnet"])(none)).toBe(true);
      expect(countedFor(["opus"])(none)).toBe(false);
      // An agent that does not say which model that is may still say which limit it uses.
      expect(countedFor(["gemini"])(none, [])).toBe(false);
      expect(countedFor(["gemini"], true)(none, [])).toBe(true);
    }
  });
});

describe("the models of an instance", () => {
  it.effect("are asked for once in ten minutes, apart for each instance, and again while there are none", () => Effect.gen(function* () {
    const asked: Array<string | undefined> = [];
    const models = modelsPerInstance(({ setup }) =>
      Effect.sync(() => {
        asked.push(setup.homePath);
        return setup.homePath === "/empty" ? [] : [{ id: "m", label: "M" }];
      }),
    );
    const of = (homePath: string) => models({ setup: { homePath }, host: { env: {}, home: "/h", isolatedHome: "/i" } });
    for (const home of ["/a", "/b", "/a", "/empty", "/empty"]) yield* of(home);
    expect(asked).toEqual(["/a", "/b", "/empty", "/empty"]);
    yield* TestClock.adjust("11 minutes");
    yield* of("/a");
    expect(asked.at(-1)).toBe("/a");
    expect(asked).toHaveLength(5);
  }));
});
