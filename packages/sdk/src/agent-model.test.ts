/** A step that asks its agent through effect/ai. */
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Schema, Stream } from "effect";
import { type AiError, LanguageModel, Tool, Toolkit } from "effect/ai";
import { Agent, step, StepError, throughAgent, workflow } from "./index";
import { testWorkflow } from "./testing";

const options = { version: 1, input: Schema.Null };
const HAIKU = { instanceId: "claude-home", model: "haiku" };
const Writer = Agent("writer", { instanceId: "claude", model: "opus", instructions: "Write plainly.", fallbacks: [HAIKU] });
const City = Schema.Struct({ city: Schema.String, people: Schema.Number });

/** A workflow of one step, which asks the writer what `ask` asks of a language model. */
const asking = (ask: Effect.Effect<string, AiError.AiError, LanguageModel.LanguageModel>) =>
  workflow("w", options, () => step("ask", { needs: [Writer] }, ask.pipe(throughAgent({ agent: Writer }))));
const askingForCity = workflow("w", options, () =>
  step("ask", { needs: [Writer], success: City }, Effect.map(LanguageModel.generateObject({ prompt: "Name a city", schema: City }), ({ value }) => value).pipe(throughAgent({ agent: Writer }))),
);

describe("a step that asks its agent through effect/ai", () => {
  it.effect("has the agent's text, and asks as any step does: its instructions, what the system says and the question", () => Effect.gen(function* () {
    const prompt = [
      { role: "system" as const, content: "You are terse." },
      { role: "user" as const, content: "Name a river" },
    ];
    const test = yield* testWorkflow(asking(Effect.map(LanguageModel.generateText({ prompt }), ({ text }) => text)), { input: null, agent: { writer: "The Aire" } });
    expect(test.state()).toEqual({ status: "finished", value: "The Aire" });
    expect(test.asked()).toEqual([{ step: "ask", agent: "writer", instanceId: "claude", model: "opus", prompt: "Write plainly.\n\nYou are terse.\n\nName a river" }]);
    expect(test.entries().at(-1)?.agents).toEqual([{ agent: "writer", instanceId: "claude", model: "opus" }]);
  }));

  it.effect("tells the agent what was said before, when the prompt has a conversation", () => Effect.gen(function* () {
    const prompt = [
      { role: "user" as const, content: "Name a river" },
      { role: "assistant" as const, content: "The Aire" },
      { role: "user" as const, content: "And another" },
    ];
    const test = yield* testWorkflow(asking(Effect.map(LanguageModel.generateText({ prompt }), ({ text }) => text)), { input: null, agent: { writer: "The Calder" } });
    expect(test.asked()[0]?.prompt).toContain("<your-answer>\nThe Aire\n</your-answer>");
    expect(test.asked()[0]?.prompt).toMatch(/And another$/);
  }));

  it.effect("has an object by its schema, which the agent is told and held to", () => Effect.gen(function* () {
    const test = yield* testWorkflow(askingForCity, { input: null, agent: { writer: 'Here it is:\n```json\n{"city":"Leeds","people":800000}\n```' } });
    expect(test.state()).toEqual({ status: "finished", value: { city: "Leeds", people: 800000 } });
    expect(test.asked()[0]?.prompt).toContain("Name a city\n\nAnswer only with JSON that fits this JSON Schema:");
    expect(test.asked()[0]?.answerSchema).toMatchObject({ type: "object", required: ["city", "people"] });
  }));

  it.effect("fails the step as an answer that does not fit does, to be tried again", () => Effect.gen(function* () {
    const test = yield* testWorkflow(askingForCity, { input: null, agent: { writer: '{"city":"Leeds"}' } });
    expect(test.state()).toMatchObject({ status: "failed", error: { signature: "answer_does_not_fit" } });
  }));

  it.effect("streams the answer, which comes whole once the agent has given it", () => Effect.gen(function* () {
    const ask = Stream.runCollect(LanguageModel.streamText({ prompt: "Name a river" })).pipe(
      Effect.map((parts) => parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")),
    );
    const test = yield* testWorkflow(asking(ask), { input: null, agent: { writer: "The Aire" } });
    expect(test.state()).toEqual({ status: "finished", value: "The Aire" });
  }));

  it.effect("is stood in for by a fallback when the agent has no room, as any step is", () => Effect.gen(function* () {
    const test = yield* testWorkflow(asking(Effect.map(LanguageModel.generateText({ prompt: "Write" }), ({ text }) => text)), {
      input: null,
      agent: ({ instanceId }) => (instanceId === "claude" ? new StepError({ signature: "provider_rate_limit_claude", message: "No room", retryable: true }) : `By ${instanceId}`),
    });
    expect(test.state()).toEqual({ status: "finished", value: "By claude-home" });
  }));

  it.effect("tells a usage limit and a lost sign-in by their kind, and fails the step with what the agent failed with", () => Effect.gen(function* () {
    const failing = (signature: string, kind: Set<string>) =>
      testWorkflow(asking(Effect.map(LanguageModel.generateText({ prompt: "Write" }).pipe(Effect.tapError((error) => Effect.sync(() => kind.add(error.reason._tag)))), ({ text }) => text)), {
        input: null,
        agent: () => new StepError({ signature, message: "No", retryable: signature !== "agent_signed_out" }),
      });
    // A step that may be tried again is asked more than once.
    const kinds = new Set<string>();
    for (const signature of ["provider_rate_limit_claude", "agent_signed_out", "agent_timed_out"]) {
      const test = yield* failing(signature, kinds);
      expect(test.state()).toMatchObject({ status: "failed", error: { signature, message: "No" } });
    }
    expect([...kinds]).toEqual(["RateLimitError", "AuthenticationError", "InternalProviderError"]);
  }));

  it.effect("puts a picture of the prompt in the folder that the agent works in", () => Effect.gen(function* () {
    const written: Array<string> = [];
    const files = FileSystem.makeNoop({ makeDirectory: () => Effect.void, writeFile: (path) => Effect.sync(() => void written.push(path)) });
    const content = [
      { type: "text" as const, text: "What does this show?" },
      { type: "file" as const, mediaType: "image/png", fileName: "chart.png", data: new Uint8Array([1, 2, 3]) },
    ];
    const ask = Effect.map(LanguageModel.generateText({ prompt: [{ role: "user" as const, content }] }), ({ text }) => text);
    const looking = workflow("w", options, () => step("ask", { needs: [Writer] }, ask.pipe(throughAgent({ agent: Writer }), Effect.provideService(FileSystem.FileSystem, files))));
    const test = yield* testWorkflow(looking, { input: null, agent: { writer: "A bar chart" } });
    expect(test.state()).toEqual({ status: "finished", value: "A bar chart" });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^\/test-run\/attached\/[0-9a-f]{8}-chart\.png$/);
    expect(test.asked()[0]?.prompt).toContain(`"${written[0]?.replace("/test-run/", "")}" (image/png)`);
  }));

  it.effect("refuses a toolkit in the request, and says how an agent is lent tools", () => Effect.gen(function* () {
    const LookUp = Tool.make("LookUp", { description: "Looks up", parameters: Schema.Struct({ sku: Schema.String }), success: Schema.String });
    const ask = Effect.map(LanguageModel.generateText({ prompt: "How much?", toolkit: Toolkit.make(LookUp), disableToolCallResolution: true }), ({ text }) => text);
    const test = yield* testWorkflow(asking(ask), { input: null, agent: { writer: "12" } });
    expect(test.state()).toMatchObject({ status: "failed", error: { signature: "agent_request_unaskable" } });
    expect(test.asked()).toHaveLength(0);
  }));
});
