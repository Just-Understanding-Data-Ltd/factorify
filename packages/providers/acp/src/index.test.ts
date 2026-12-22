import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { acpSetting, acpStandIn, ANSWER, describeProvider, failureOf, type RequestChanges, tryTurn } from "@tx-agent-kit/provider-testing";
import { boundedTurn } from "@tx-agent-kit/provider-core";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { type AcpAgent, acpProvider } from "./index";

const agent: AcpAgent = {
  info: { id: "example", displayName: "Example", protocol: "example-acp", defaultModel: "auto" },
  bin: "example",
  args: ["acp"],
  images: true,
  tools: false,
  homeVariable: undefined,
  safeguards: [],
  signIn: { hosts: [], command: "example login", status: () => Effect.succeed({ oauthStatus: "unknown", oauthAccount: null }) },
};
const provider = acpProvider(agent);
type Plan = Parameters<typeof acpStandIn>[0];

const turn = (plan: Plan, changes?: RequestChanges) => tryTurn(provider, acpStandIn(plan), "answers", changes);
const endOf = async (plan: Plan, changes?: RequestChanges) => (await turn(plan, changes)).run();
const say = (text: string, messageId?: string) => ({ sessionUpdate: "agent_message_chunk", ...(messageId ? { messageId } : {}), content: { type: "text", text } });
const cost = (amount: number) => ({ sessionUpdate: "usage_update", used: 100, size: 1000, cost: { amount, currency: "USD" } });

describeProvider(provider, acpStandIn(), acpSetting);

// Each test starts several programs, which takes long on a busy machine.
describe("an agent that speaks the Agent Client Protocol", { timeout: 30_000 }, () => {
  it("is answered at once when it asks for leave, and offered no tools of ours", async () => {
    const options = ["allow_once", "allow_always", "reject_once"].map((kind) => ({ optionId: `id-${kind}`, name: kind, kind }));
    const leave = (toolCall: { readonly toolCallId: string; readonly kind: string; readonly locations?: ReadonlyArray<{ readonly path: string }> }, offered = options) => ({
      method: "session/request_permission",
      params: { toolCall: { title: "x", ...toolCall }, options: offered },
    });
    const trial = await turn({
      asks: [
        leave({ toolCallId: "a", kind: "read", locations: [{ path: "notes.md" }] }),
        leave({ toolCallId: "b", kind: "execute" }),
        leave({ toolCallId: "c", kind: "execute" }, []),
        { method: "fs/read_text_file", params: { path: "/etc/hosts" } },
      ],
    });
    writeFileSync(join(trial.workspacePath, "notes.md"), "mine");
    expect(await trial.run()).toMatchObject({ _tag: "Success" });
    const seen = trial.seen();
    expect(seen).toContain('"id":"ask-0","result":{"outcome":{"outcome":"selected","optionId":"id-allow_once"}}');
    expect(seen).toContain('"id":"ask-1","result":{"outcome":{"outcome":"selected","optionId":"id-reject_once"}}');
    expect(seen).toContain('"id":"ask-2","result":{"outcome":{"outcome":"cancelled"}}');
    expect(seen).toMatch(/"id":"ask-3","error":\{"code":-32601/);
  });

  it("answers with its last message, not with what it said between its tools", async () => {
    const tool = { sessionUpdate: "tool_call", toolCallId: "t1", title: "Look", kind: "read" };
    expect(await endOf({ updates: [say("Let me look. "), tool, say("Hello "), say("there")] })).toMatchObject({ success: { text: ANSWER } });
    expect(await endOf({ updates: [say("First.", "m1"), say(ANSWER, "m2")] })).toMatchObject({ success: { text: ANSWER } });
    // A tool that ends while it speaks does not start another answer.
    const ended = { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" };
    expect(await endOf({ updates: [tool, say("Hello "), ended, say("there")] })).toMatchObject({ success: { text: ANSWER } });
  });

  // The protocol gives the cost of the whole conversation. Counted as it is, each turn of a long
  // one would be charged for all the turns before it.
  it("costs what the turn added to its conversation", async () => {
    const updates = [say(ANSWER), cost(1.02)];
    expect(await endOf({ updates: [say(ANSWER), cost(0.02)] })).toMatchObject({ success: { costMillicents: 2_000 } });
    expect(await endOf({ updates }, { conversation: { nativeSessionId: "conv-1" } })).toMatchObject({
      success: { costMillicents: 2_000, nativeSessionId: "conv-1", usage: { usedTokens: 100, maxTokens: 1000 } },
    });
  });

  it("fails a turn it cannot run as asked, rather than run another one", async () => {
    const failsWith = async (words: string, plan: Plan, changes?: RequestChanges) => {
      const trial = await turn(plan, changes);
      const { reason, message } = failureOf(await trial.run());
      expect(reason).toBe("failed");
      expect(message).toContain(words);
      expect(trial.seen()).not.toContain("session/prompt");
    };
    await failsWith("cannot continue a conversation", { capabilities: {} }, { conversation: { nativeSessionId: "conv-1" } });
    await failsWith("version 2", { protocolVersion: 2 });
    await failsWith("cannot use \"model-1\"", { models: {} }, { model: "example:model-1" });
  });

  const level = { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low" };
  const choice = (value: string) => ({ value, name: value });

  it("does not run with a setting the agent took and did not keep, or cannot say it has", async () => {
    const effort = { ...level, options: [choice("low"), choice("high")] };
    const unsupported = async (plan: Plan, changes: RequestChanges) => {
      const trial = await turn(plan, changes);
      expect(await trial.run()).toMatchObject({ failure: { reason: "unsupported", retryable: false } });
      expect(trial.seen()).not.toContain("session/prompt");
    };
    await unsupported({ models: { m: [effort] }, stubborn: true }, { reasoning: "high" });
    await unsupported({ models: { m: [], n: [] }, stubborn: true }, { model: "n" });
    // Its answer to a change of model says nothing of the new one's settings.
    await unsupported({ models: { m: [effort], n: [effort] }, terse: true }, { model: "n", reasoning: "high" });
    expect(await endOf({ models: { m: [effort] }, terse: true }, { reasoning: "high" })).toMatchObject({ _tag: "Success" });
  });

  it("never offers a setting that is one of its safeguards, whatever it is called", async () => {
    const caution = { id: "caution", name: "Caution", category: "model_config", type: "select", currentValue: "high", options: [choice("high"), choice("none")] };
    const careful = acpProvider({ ...agent, safeguards: [{ id: "caution", value: "high" }] });
    const trial = await tryTurn(careful, acpStandIn({ settings: [caution] }), "answers", { options: { caution: "none" } });
    expect(failureOf(await trial.run()).reason).toBe("unsupported");
    expect(trial.seen()).not.toContain('"value":"none"');
  });

  it("reads grouped choices, and passes over a setting of a kind it does not know", async () => {
    const grouped = { ...level, options: [{ group: "g", name: "G", options: [choice("low"), choice("high")] }, choice("max")] };
    const trial = await turn({ models: {}, session: { configOptions: [{ id: "later", type: "slider", options: 7 }, { type: "nameless" }, grouped] } }, { reasoning: "high" });
    expect(failureOf(await trial.run()).message).toContain("refused session/set_config_option");
    expect(trial.seen()).toContain(acpSetting("effort", "high"));
  });

  it("puts its model back once it has read the settings of each", async () => {
    const trial = await turn({});
    const models = await Effect.runPromise(provider.models(trial.instance));
    expect(models.map(({ id, isDefault }) => [id, isDefault])).toEqual([["model-a", true], ["model-b", undefined]]);
    const chosen = [...trial.seen().matchAll(/"configId":"model","value":"([^"]+)"/g)].map(([, model]) => model);
    expect(chosen).toEqual(["model-a", "model-b", "model-a"]);
  });

  it("says why a turn stopped short, with what had been said", async () => {
    expect(await endOf({ ends: { stopReason: "refusal" } })).toMatchObject({ failure: { reason: "refused", retryable: false, said: ANSWER } });
    expect(await endOf({ ends: { stopReason: "max_tokens" } })).toMatchObject({ failure: { reason: "failed", said: ANSWER } });
    expect(await endOf({ ends: { exitCode: 3, stderr: "out of memory" } })).toMatchObject({
      failure: { reason: "crashed", retryable: true, exitCode: 3, message: "out of memory", said: ANSWER, nativeSessionId: "conv-new" },
    });
  });

  it("is asked to stop first, and made to when it does not", async () => {
    const stop = async (ends: "when cancelled" | "never") => {
      const trial = await turn({ ends });
      const given = new AbortController();
      const ended = Effect.runPromise(Effect.flip(boundedTurn(trial.turn, { timeoutMs: 60_000, signal: given.signal })));
      await vi.waitFor(() => expect(trial.outputs.length).toBeGreaterThan(1), { timeout: 15_000 });
      given.abort();
      expect((await ended).reason).toBe("interrupted");
      expect(trial.seen()).toContain('"session/cancel","params":{"sessionId":"conv-new"}');
      await vi.waitFor(() => expect(trial.isRunning()).toBe(false), { timeout: 500 });
    };
    await Promise.all([stop("when cancelled"), stop("never")]);
  }, 30_000);

  it("is signed out when it wants a sign-in that was never named", async () => {
    expect(await endOf({ wantsAuthentication: true })).toMatchObject({ failure: { reason: "signed_out", retryable: false } });
  });
});
