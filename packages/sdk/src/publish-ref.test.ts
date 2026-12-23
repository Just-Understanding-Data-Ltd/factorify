import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { publishRef, step, workflow } from "./index";
import { testWorkflow } from "./testing";

describe("publishRef in SDK steps", () => {
  // @spec INV-WF-066
  it("records external refs published inside a step alongside the step outcome", async () => {
    const flow = workflow("pub", { version: 1, input: Schema.Struct({ id: Schema.String }) }, ({ id }) =>
      step("deliver", Effect.gen(function* () {
        const first = yield* publishRef({
          system: "cms",
          kind: "article",
          externalId: `art-${id}`,
          url: `https://example.test/art-${id}`,
          publishedAt: "2026-06-01T12:00:00.000Z",
        });
        yield* publishRef({
          system: "feed",
          kind: "post",
          externalId: `post-${id}`,
          publishedAt: "2026-06-01T12:05:00.000Z",
        });
        return first.externalId;
      })),
    );

    const test = await Effect.runPromise(testWorkflow(flow, { input: { id: "42" } }));
    expect(test.state()).toEqual({ status: "finished", value: "art-42" });
    expect(test.entries()[0]?.refs).toEqual([
      {
        system: "cms",
        kind: "article",
        externalId: "art-42",
        url: "https://example.test/art-42",
        publishedAt: "2026-06-01T12:00:00.000Z",
      },
      {
        system: "feed",
        kind: "post",
        externalId: "post-42",
        publishedAt: "2026-06-01T12:05:00.000Z",
      },
    ]);
  });

  it("fails the step when a required ref field is empty", async () => {
    const flow = workflow("bad-pub", { version: 1, input: Schema.Struct({}) }, () =>
      step("deliver", Effect.gen(function* () {
        yield* publishRef({ system: "", kind: "post", externalId: "1", publishedAt: "2026-06-01T12:00:00.000Z" });
        return "ok";
      })),
    );
    const test = await Effect.runPromise(testWorkflow(flow, { input: {} }));
    expect(test.state()).toMatchObject({ status: "failed" });
  });
});
