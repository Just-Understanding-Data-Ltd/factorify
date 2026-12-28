import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { programProvider } from "./cli";
import type { TurnFailure, TurnRequest, TurnResult } from "./contract";
import { turnFailure } from "./failure";
import type { ProviderLimit } from "./model";

const REQUEST: TurnRequest = {
  turnId: "turn_1",
  model: "gemini-3-pro",
  prompt: "Say hello",
  workspacePath: "/work",
  setup: {},
  host: { env: {}, home: "/home", isolatedHome: "/isolated" },
  onOutput: () => undefined,
};
const SILENT = turnFailure("failed", "warning: run ended with no output and no recorded error", { exitCode: 0, nativeSessionId: "conv-1" });
const limit = (remainingPct: number, words: ReadonlyArray<string> = ["gemini"]): ProviderLimit => ({ name: "Weekly", models: { label: words.join(" "), words }, periodMinutes: 10_080, remainingPct });

/** A program whose turn ends as given, and that tells of its limits as given, or cannot. */
const programThat = (ends: TurnFailure | TurnResult, tells?: Effect.Effect<ReadonlyArray<ProviderLimit>, TurnFailure>) => {
  let asked = 0;
  const provider = programProvider({
    info: { id: "an-agent", displayName: "An agent", protocol: "an-agent-rpc", defaultModel: "auto" },
    capabilities: { resume: true, fork: false },
    bin: "an-agent",
    homeVariable: undefined,
    signIn: { hosts: [], command: "an-agent login", status: () => Effect.succeed({ oauthStatus: "unknown", oauthAccount: null }) },
    chosenModel: (model) => model,
    listModels: () => Effect.succeed([]),
    ...(tells === undefined ? {} : { limits: () => Effect.suspend(() => ((asked += 1), tells)) }),
    converse: () => ("text" in ends ? Effect.succeed(ends) : Effect.fail(ends)),
  });
  return { ended: (request: Partial<TurnRequest> = {}) => Effect.result(provider.runTurn({ ...REQUEST, ...request })), asked: () => asked };
};

describe("a program whose turn failed without saying why", () => {
  it.effect("is at its usage limit when nothing is left of a limit that its model uses up, so that it is waited for or another is asked", () => Effect.gen(function* () {
    for (const ends of [SILENT, turnFailure("crashed", "exit 1", { exitCode: 1 })]) {
      const { ended } = programThat(ends, Effect.succeed([limit(100, ["claude"]), limit(0)]));
      expect(yield* ended()).toMatchObject({ failure: { reason: "rate_limited", retryable: true, message: ends.message, exitCode: ends.exitCode } });
    }
    expect(yield* programThat(SILENT, Effect.succeed([limit(0)])).ended()).toMatchObject({ failure: { nativeSessionId: "conv-1" } });
  }));

  it.effect("has failed as it said when something is left, when the limit is of other models, or when it cannot tell its limits", () => Effect.gen(function* () {
    const cannotTell = Effect.fail(turnFailure("crashed", "It did not say what is left of its limits"));
    for (const tells of [Effect.succeed([limit(0.1)]), Effect.succeed([limit(0, ["claude"])]), Effect.succeed([]), cannotTell, undefined]) {
      expect(yield* programThat(SILENT, tells).ended()).toMatchObject({ failure: { reason: "failed", retryable: false, message: SILENT.message } });
    }
  }));

  it.effect("is not asked for its limits when a key pays, nor after a turn that answered or said itself why it failed", () => Effect.gen(function* () {
    const paid = programThat(SILENT, Effect.succeed([limit(0)]));
    expect(yield* paid.ended({ setup: { apiKey: "a-key" } })).toMatchObject({ failure: { reason: "failed" } });
    expect(paid.asked()).toBe(0);
    const told: ReadonlyArray<TurnFailure | TurnResult> = [
      { text: "Hello there" },
      turnFailure("signed_out", "Please sign in"),
      turnFailure("refused", "Against the usage policy"),
      turnFailure("unsupported", "No such setting"),
      turnFailure("timed_out", "It hung"),
      turnFailure("interrupted", "It was stopped"),
    ];
    for (const ends of told) {
      const { ended, asked } = programThat(ends, Effect.succeed([limit(0)]));
      expect(yield* ended()).toMatchObject("text" in ends ? { success: ends } : { failure: { reason: ends.reason } });
      expect(asked()).toBe(0);
    }
  }));
});
