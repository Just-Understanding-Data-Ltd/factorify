/** Who answers when the agent that was meant to has no room left, and what is written down of it. */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import { Agent, agent, type AgentThread, askAgent, step, StepError, Tool, workflow } from "./index";
import { type AgentAsk } from "./journal";
import { AgentSettings, choicesSetBy, choose } from "./settings";
import { testWorkflow } from "./testing";

const options = { version: 1, input: Schema.Null };
const HAIKU = { instanceId: "claude-home", model: "haiku" };
const NEON = { instanceId: "agy", model: "neon", reasoning: "high" } as const;
const Writer = Agent("writer", { instanceId: "claude", model: "opus", fallbacks: [NEON, HAIKU] });

const noRoom = ({ instanceId }: AgentAsk) => new StepError({ signature: `provider_rate_limit_${instanceId}`, message: `${instanceId} has no room`, retryable: true });
/** Every instance answers with its name, but for those that fail. */
const played = (failing: Readonly<Record<string, (ask: AgentAsk) => StepError>>) => (ask: AgentAsk) => failing[ask.instanceId]?.(ask) ?? `By ${ask.instanceId}`;
const drafting = workflow("w", options, () => Effect.map(agent("draft", { agent: Writer, prompt: "Write" }), ({ value }) => value));

describe("an agent with fallbacks", () => {
  it.effect("answers itself while it has room", () => Effect.gen(function* () {
    const test = yield* testWorkflow(drafting, { input: null, agent: played({}) });
    expect(test.state()).toEqual({ status: "finished", value: "By claude" });
    expect(test.entries().find(({ name }) => name === "draft")?.agents).toEqual([{ agent: "writer", instanceId: "claude", model: "opus" }]);
  }));

  // @spec INV-WF-165
  it.effect("is stood in for by the first of them that has room, and the step says for whom and why", () => Effect.gen(function* () {
    const test = yield* testWorkflow(drafting, { input: null, agent: played({ claude: noRoom, agy: noRoom }) });
    expect(test.state()).toEqual({ status: "finished", value: "By claude-home" });
    const standsInFor = { instanceId: "claude", model: "opus", because: "provider_rate_limit_claude" };
    expect(test.entries().find(({ name }) => name === "draft")?.agents).toEqual([
      { agent: "writer", instanceId: "claude", model: "opus", failedWith: "provider_rate_limit_claude" },
      { agent: "writer", ...NEON, standsInFor, failedWith: "provider_rate_limit_agy" },
      { agent: "writer", ...HAIKU, standsInFor },
    ]);
  }));

  it.effect("is stood in for when it is signed out, but not when it fails at the work", () => Effect.gen(function* () {
    const failing = (signature: string) => testWorkflow(drafting, { input: null, agent: played({ claude: () => new StepError({ signature, message: "No" }) }) });
    expect((yield* failing("agent_signed_out")).state()).toEqual({ status: "finished", value: "By agy" });
    for (const signature of ["agent_error_result", "agent_timed_out", "agent_refused", "agent_setting_unsupported"]) {
      const test = yield* failing(signature);
      expect(test.state()).toMatchObject({ status: "failed", error: { signature } });
      expect(test.asked()).toHaveLength(1);
    }
  }));

  it.effect("waits for its own room when nobody else has any, or is not there", () => Effect.gen(function* () {
    const notHere = ({ instanceId }: AgentAsk) => new StepError({ signature: "agent_unavailable", message: "Not here", needs: [`agent:${instanceId}`] });
    const asking = workflow("w", options, () =>
      step("ask", { needs: [Writer] }, Effect.map(Effect.flip(askAgent({ agent: Writer, prompt: "Write" })), ({ signature, retryable, needs = [] }) => `${signature} ${retryable === true} ${needs.length}`)),
    );
    const test = yield* testWorkflow(asking, { input: null, agent: played({ claude: noRoom, agy: noRoom, "claude-home": notHere }) });
    expect(test.state()).toEqual({ status: "finished", value: "provider_rate_limit_claude true 0" });
  }));

  it.effect("hands its conversation on, which can move once more, and still says whom it was meant for", () => Effect.gen(function* () {
    const threads: Array<AgentThread> = [];
    const writing = workflow("w", options, () => Effect.gen(function* () {
      const first = yield* agent("draft", { agent: Writer, prompt: "Write" });
      const second = yield* agent("fix", { thread: first.thread, prompt: "Shorten it" });
      const third = yield* agent("title", { thread: second.thread, prompt: "Name it" });
      threads.push(first.thread, second.thread, third.thread);
      return third.value;
    }));
    const test = yield* testWorkflow(writing, {
      input: null,
      agent: (ask, name) => (ask.instanceId === "claude" || (name === "title" && ask.instanceId === "agy") ? noRoom(ask) : `By ${ask.instanceId}`),
    });
    expect(test.state()).toEqual({ status: "finished", value: "By claude-home" });
    const standsInFor = { instanceId: "claude", model: "opus", because: "provider_rate_limit_claude" };
    expect(threads).toMatchObject([
      { ...NEON, fallbacks: [HAIKU], standsInFor },
      { ...NEON, fallbacks: [HAIKU], standsInFor },
      { ...HAIKU, standsInFor },
    ]);
    // Nobody asks claude again in the same conversation.
    expect(test.asked().map(({ step, instanceId }) => [step, instanceId])).toEqual([["draft", "claude"], ["draft", "agy"], ["fix", "agy"], ["title", "agy"], ["title", "claude-home"]]);
  }));

  it.effect("is asked, and lent tools, by who answers", () => Effect.gen(function* () {
    const look = Tool("look", { description: "Looks", input: Schema.Struct({}), run: () => Effect.succeed("seen") });
    const drawing = workflow("w", options, () =>
      Effect.map(
        agent("draw", { agent: Writer, prompt: ({ instanceId }) => (instanceId === "agy" ? "Write the file" : "Call look"), tools: ({ instanceId }) => (instanceId === "agy" ? [] : [look]) }),
        ({ value }) => value,
      ),
    );
    const test = yield* testWorkflow(drawing, { input: null, agent: played({ claude: noRoom }) });
    expect(test.asked().map(({ prompt, tools = [] }) => [prompt, tools.length])).toEqual([["Call look", 1], [expect.stringMatching(/^Write the file\n\nAn earlier try at this did not finish/), 0]]);
  }));

  // @spec INV-WF-169
  it.effect("asks a fallback with room straight away when the one meant to answer is down to its reserve", () => Effect.gen(function* () {
    const threads: Array<AgentThread> = [];
    const writing = workflow("w", options, () => Effect.gen(function* () {
      const first = yield* agent("draft", { agent: Writer, prompt: "Write" });
      const second = yield* agent("fix", { thread: first.thread, prompt: "Shorten it" });
      threads.push(first.thread, second.thread);
      return second.value;
    }));
    const test = yield* testWorkflow(writing, { input: null, agent: played({}), atReserve: ({ instanceId }) => instanceId === "claude" });
    const standsInFor = { instanceId: "claude", model: "opus", because: "provider_reserve_claude" };
    expect(test.state()).toEqual({ status: "finished", value: "By agy" });
    expect(test.asked().map(({ step: name, instanceId, prompt }) => [name, instanceId, prompt])).toEqual([["draft", "agy", "Write"], ["fix", "agy", "Shorten it"]]);
    expect(test.entries().find(({ name }) => name === "draft")?.agents).toEqual([{ agent: "writer", ...NEON, standsInFor }]);
    expect(threads).toMatchObject([{ ...NEON, fallbacks: [HAIKU], standsInFor }, { ...NEON, fallbacks: [HAIKU], standsInFor }]);
  }));

  it.effect("still asks the one meant to answer when every fallback is down to its reserve too, or cannot take over", () => Effect.gen(function* () {
    const allLow = yield* testWorkflow(drafting, { input: null, agent: played({}), atReserve: () => true });
    expect(allLow.state()).toEqual({ status: "finished", value: "By claude" });
    expect(allLow.entries().find(({ name }) => name === "draft")?.agents).toEqual([{ agent: "writer", instanceId: "claude", model: "opus" }]);

    const notHere = ({ instanceId }: AgentAsk) => new StepError({ signature: "agent_unavailable", message: "Not here", needs: [`agent:${instanceId}`] });
    const noneReady = yield* testWorkflow(drafting, {
      input: null,
      agent: played({ agy: noRoom, "claude-home": notHere }),
      atReserve: ({ instanceId }) => instanceId === "claude",
    });
    expect(noneReady.state()).toEqual({ status: "finished", value: "By claude" });
    expect(noneReady.entries().find(({ name }) => name === "draft")?.agents?.at(-1)).toEqual({ agent: "writer", instanceId: "claude", model: "opus" });

    const brokenFallback = yield* testWorkflow(drafting, {
      input: null,
      agent: played({ agy: () => new StepError({ signature: "agent_error_result", message: "Broke" }) }),
      atReserve: ({ instanceId }) => instanceId === "claude",
    });
    expect(brokenFallback.state()).toMatchObject({ status: "failed", error: { signature: "agent_error_result" } });
    expect(brokenFallback.asked().map(({ instanceId }) => instanceId)).toEqual(["agy"]);

    const solo = workflow("w", options, () => Effect.map(agent("watch", { agent: Agent("watcher", { instanceId: "agy", model: "neon" }), prompt: "Watch" }), ({ value }) => value));
    const watched = yield* testWorkflow(solo, { input: null, agent: played({}), atReserve: () => true });
    expect(watched.state()).toEqual({ status: "finished", value: "By agy" });
  }));

  // @spec INV-WF-171
  it.effect("asks nobody who is to stop at its reserve, but whoever else may answer, and waits when there is none", () => Effect.gen(function* () {
    const asking = workflow("w", options, () =>
      step("ask", { needs: [Writer] }, Effect.map(Effect.flip(askAgent({ agent: Writer, prompt: "Write" })), ({ signature, retryable }) => `${signature} ${retryable === true}`)),
    );
    const stopping = (...ids: ReadonlyArray<string>) => ({ atReserve: () => true, stopsAtReserve: ({ instanceId }: { readonly instanceId: string }) => ids.includes(instanceId) });

    // The others are down to a reserve that may still be used.
    const other = yield* testWorkflow(drafting, { input: null, agent: played({}), ...stopping("claude") });
    expect(other.state()).toEqual({ status: "finished", value: "By agy" });

    const nobody = yield* testWorkflow(asking, { input: null, agent: played({}), ...stopping("claude", "agy", "claude-home") });
    expect(nobody.state()).toEqual({ status: "finished", value: "provider_reserve_claude true" });
    expect(nobody.asked()).toEqual([]);

    // Not even when all who may be asked have no room.
    const full = yield* testWorkflow(asking, { input: null, agent: played({ agy: noRoom, "claude-home": noRoom }), ...stopping("claude") });
    expect(full.state()).toEqual({ status: "finished", value: "provider_reserve_claude true" });
    expect(full.asked().map(({ instanceId }) => instanceId)).toEqual(["agy", "claude-home"]);

    const onlyFallback = yield* testWorkflow(drafting, { input: null, agent: played({ claude: noRoom, "claude-home": noRoom }), ...stopping("agy") });
    expect(onlyFallback.asked().map(({ instanceId }) => instanceId)).not.toContain("agy");

    const Watcher = Agent("watcher", { instanceId: "agy", model: "neon" });
    const solo = workflow("w", options, () => step("watch", { needs: [Watcher] }, Effect.map(Effect.flip(askAgent({ agent: Watcher, prompt: "Watch" })), ({ signature }) => signature)));
    const watched = yield* testWorkflow(solo, { input: null, agent: played({}), ...stopping("agy") });
    expect(watched.state()).toEqual({ status: "finished", value: "provider_reserve_agy" });
    expect(watched.asked()).toEqual([]);
  }));
});

describe("whose fallbacks count", () => {
  const fallbacksOf = (arm: Schema.JsonObject, whom: Parameters<typeof choose>[1]) => Result.map(choose(arm, whom), ({ fallbacks = [] }) => fallbacks.map(({ instanceId }) => instanceId));
  const arm = { provider: "claude", model: "sonnet", fallbacks: [NEON] };

  it("are those of whoever says which model answers, because they stand in for that one", () => {
    expect(fallbacksOf(arm, { agent: Agent("critic") })).toEqual(Result.succeed(["agy"]));
    expect(fallbacksOf(arm, { agent: Agent("critic", { reasoning: "low" }) })).toEqual(Result.succeed(["agy"]));
    expect(fallbacksOf(arm, { agent: Agent("critic", { model: "opus" }) })).toEqual(Result.succeed([]));
    expect(fallbacksOf(arm, { agent: Writer })).toEqual(Result.succeed(["agy", "claude-home"]));
    expect(fallbacksOf({ agents: { writer: { model: "haiku" } } }, { agent: Writer })).toEqual(Result.succeed([]));
    expect(fallbacksOf({ agents: { writer: { fallbacks: [HAIKU] } } }, { agent: Writer })).toEqual(Result.succeed(["claude-home"]));
    expect(fallbacksOf(arm, { model: "opus" })).toEqual(Result.succeed([]));
  });

  it("are checked with what else an arm sets", () => {
    expect(Result.isFailure(choose({ ...arm, fallbacks: [{ model: "neon" }] }, {}))).toBe(true);
    expect(Result.isFailure(choose({ ...arm, fallbacks: [{ instanceId: "agy", modle: "neon" }] }, {}))).toBe(true);
    expect(choicesSetBy({ fallbacks: [NEON] }, [])).toEqual(Result.succeed([NEON]));
    expect(Schema.decodeUnknownResult(AgentSettings)({ instanceId: "claude", fallbacks: [NEON] })).toEqual(Result.succeed({ instanceId: "claude", fallbacks: [NEON] }));
  });
});
