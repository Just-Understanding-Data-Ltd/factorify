import type { TurnTool } from "@factorify/provider-core";
import { acpSetting, acpStandIn, describeProvider, failureOf, GIVEN_TOOL, type SessionConfigOption, tryTurn } from "@factorify/provider-testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { kiroProvider, readStatus } from "./index";

const autopilot: SessionConfigOption = { id: "autopilot", name: "Autopilot", category: "model_config", type: "select", currentValue: "on", options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] };
/** How Kiro asks for leave to call a tool of a server. It names no kind. */
const toolAsk = (serverName: string, toolName: string, version = 1) => ({
  toolCall: { title: `@factorify/${GIVEN_TOOL.name}`, status: "pending" as const },
  _meta: { kiro: { mcpTool: { version, identity: { serverName, toolName } } } },
});
const standIn = acpStandIn({ settings: [autopilot], toolAsk: toolAsk("factorify", GIVEN_TOOL.name) });

describeProvider(kiroProvider, standIn, acpSetting);

describe("Kiro", { timeout: 30_000 }, () => {
  it("is taken off autopilot before it is given the prompt", async () => {
    const trial = await tryTurn(kiroProvider, standIn, "answers", { env: { KIRO_API_KEY: "the-host-s" } });
    expect(await trial.run()).toMatchObject({ _tag: "Success" });
    expect(trial.seen()).toMatch(/"configId":"autopilot","value":"off"[^]*"session\/prompt"/);
    expect(trial.seen()).not.toContain("the-host-s");
  });

  it("does not run in a version whose autopilot cannot be turned off", async () => {
    const trial = await tryTurn(kiroProvider, acpStandIn(), "answers");
    expect(failureOf(await trial.run()).message).toContain("autopilot: off");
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
    expect(failureOf(await trial.run()).message).toContain("autopilot: off");
    expect(trial.seen()).not.toContain("session/prompt");
  });

  // Its title may be words of the model's. The identity is what Kiro itself found the tool to be.
  it("may call a tool only when Kiro's own identity of it is one that the turn lent", async () => {
    const tools: ReadonlyArray<TurnTool> = [
      { name: GIVEN_TOOL.name, description: "The price of a product", inputSchema: { type: "object" }, call: () => Effect.succeed({ text: "12 euros", isError: false }) },
    ];
    const answerTo = async (ask: Parameters<typeof toolAsk> | undefined) => {
      const { toolCall, ...identity } = toolAsk(...(ask ?? ["", ""]));
      const trial = await tryTurn(kiroProvider, acpStandIn({ settings: [autopilot], toolAsk: { toolCall, ...(ask ? identity : {}) } }), "uses a tool", { tools });
      return trial.run();
    };
    expect(await answerTo(["factorify", GIVEN_TOOL.name])).toMatchObject({ success: { text: "12 euros" } });
    for (const ask of [["elsewhere", GIVEN_TOOL.name], ["factorify", "delete_everything"], ["factorify", GIVEN_TOOL.name, 2], undefined] as const) {
      expect(await answerTo(ask && [...ask]), String(ask)).toMatchObject({ success: { text: `It may not call ${GIVEN_TOOL.name}` } });
    }
  });

  it("reads who is signed in from its account", () => {
    expect(readStatus(0, '{"accountType":"BuilderId","email":"dev@example.com"}\nProfile: x\n')).toEqual({
      oauthStatus: "authenticated",
      oauthAccount: "dev@example.com",
    });
    expect(readStatus(1, '{"account":null}')).toEqual({ oauthStatus: "unauthenticated", oauthAccount: null });
    expect(readStatus(1, "")).toEqual({ oauthStatus: "unknown", oauthAccount: null });
  });

  it("does not take its key to an address other than its own", () => {
    expect(kiroProvider.missingSetup({ apiKey: "k", baseUrl: "https://gateway.test" })).toMatch(/remove the base URL/);
    expect(kiroProvider.missingSetup({ apiKey: "k" })).toBeUndefined();
    expect(kiroProvider.missingSetup({ baseUrl: "https://gateway.test" })).toBeUndefined();
  });
});
