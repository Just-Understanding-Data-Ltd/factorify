import { Effect, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { agent, agentJson, step, workflow } from "./index";
import { testWorkflow } from "./testing";

const Topic = Schema.Struct({ title: Schema.String });
const Facts = Schema.Struct({ facts: Schema.Array(Schema.String), sources: Schema.Int });
type Facts = typeof Facts.Type;

// Stages are functions: what one needs from another is in its parameters.
const research = (title: string) => step("research", { success: Facts }, agentJson(Facts, { prompt: `Facts about ${title}` }));
const draft = (from: Facts) => step("draft", agent({ prompt: `Write from: ${from.facts.join("; ")}` }));

const article = workflow("article", { version: 1, input: Topic }, ({ title }) =>
  Effect.gen(function* () {
    const found = yield* research(title);
    return yield* draft(found);
  }),
);

describe("agentJson", () => {
  it("gives the next stage the answer as typed data", async () => {
    const prompts: Array<string> = [];
    const run = await Effect.runPromise(
      testWorkflow(article, {
        input: { title: "rivers" },
        agent: ({ prompt }, name) => {
          prompts.push(prompt);
          return name === "research" ? 'Here you are:\n```json\n{"facts":["long","wet"],"sources":2}\n```' : "An article.";
        },
      }),
    );
    expect(run.state()).toEqual({ status: "finished", value: "An article." });
    expect(prompts[0]).toContain('"sources"');
    expect(prompts[1]).toBe("Write from: long; wet");
  });

  it("asks again when the answer does not fit", async () => {
    let asked = 0;
    const run = await Effect.runPromise(
      testWorkflow(article, {
        input: { title: "rivers" },
        agent: (_ask, name) => (name === "draft" ? "An article." : ++asked === 1 ? '{"facts":"long"}' : '{"facts":["long"],"sources":1}'),
      }),
    );
    expect(run.state()).toEqual({ status: "finished", value: "An article." });
    expect(asked).toBe(2);
  });

  it("types what goes from one stage to the next", () => {
    expectTypeOf<Effect.Success<ReturnType<typeof research>>>().toEqualTypeOf<Facts>();
    expectTypeOf(draft).parameter(0).toEqualTypeOf<Facts>();
    // A stage does not take another shape, such as a plain answer.
    expectTypeOf<string>().not.toExtend<Parameters<typeof draft>[0]>();
    expectTypeOf<{ readonly facts: ReadonlyArray<number>; readonly sources: number }>().not.toExtend<Parameters<typeof draft>[0]>();
  });
});
