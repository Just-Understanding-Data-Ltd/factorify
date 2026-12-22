import { acpSetting, acpStandIn, describeProvider, tryTurn } from "@tx-agent-kit/provider-testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { kiroProvider, readStatus } from "./index";

const autopilot = { id: "autopilot", name: "Autopilot", category: "model_config", type: "select", currentValue: "on", options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] };
const standIn = acpStandIn({ settings: [autopilot] });

describeProvider(kiroProvider, standIn, acpSetting);

describe("Kiro", () => {
  it("is taken off autopilot before it is given the prompt", async () => {
    const trial = await tryTurn(kiroProvider, standIn, "answers", { env: { KIRO_API_KEY: "the-host-s" } });
    expect(await trial.run()).toMatchObject({ _tag: "Success" });
    expect(trial.seen()).toMatch(/"configId":"autopilot","value":"off"[^]*"session\/prompt"/);
    expect(trial.seen()).not.toContain("the-host-s");
  });

  it("does not run in a version whose autopilot cannot be turned off", async () => {
    const trial = await tryTurn(kiroProvider, acpStandIn(), "answers");
    expect(await trial.run()).toMatchObject({ failure: { reason: "failed", message: expect.stringContaining("autopilot: off") } });
    expect(trial.seen()).not.toContain("session/prompt");
  });

  it("never lets a turn choose its autopilot, whatever kind of setting Kiro calls it", async () => {
    const trial = await tryTurn(kiroProvider, standIn, "answers", { options: { autopilot: "on" } });
    expect(await trial.run()).toMatchObject({ failure: { reason: "unsupported" } });
    const models = await Effect.runPromise(kiroProvider.models(trial.instance));
    expect(models.flatMap(({ options = [] }) => options.map(({ id }) => id))).not.toContain("autopilot");
  });

  it("does not run when Kiro stays on autopilot though it was told not to", async () => {
    const trial = await tryTurn(kiroProvider, acpStandIn({ settings: [autopilot], stubborn: true }), "answers");
    expect(await trial.run()).toMatchObject({ failure: { reason: "failed", message: expect.stringContaining("autopilot: off") } });
    expect(trial.seen()).not.toContain("session/prompt");
  });

  it("reads who is signed in from its account", () => {
    expect(readStatus(0, '{"accountType":"BuilderId","email":"dev@example.com"}\nProfile: x\n')).toEqual({
      oauthStatus: "authenticated",
      oauthAccount: "dev@example.com",
    });
    expect(readStatus(1, '{"account":null}')).toEqual({ oauthStatus: "unauthenticated", oauthAccount: null });
    expect(readStatus(1, "")).toEqual({ oauthStatus: "unknown", oauthAccount: null });
  });
});
