import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { type PublishedRef, publishRef, step, StepError, workflow } from "./index";
import { testWorkflow } from "./testing";

const ARTICLE: PublishedRef = { system: "cms", kind: "article", externalId: "art-42", publishedAt: "2026-06-01T12:00:00.000Z" };

/** A run of one step, which publishes this and then does the rest. */
const publishing = (refs: ReadonlyArray<PublishedRef>, rest: Effect.Effect<string, StepError> = Effect.succeed("live")) =>
  Effect.runPromise(
    testWorkflow(
      workflow("pub", { version: 1, input: Schema.Struct({}) }, () => step("deliver", Effect.andThen(Effect.forEach(refs, publishRef), rest))),
      { input: {} },
    ),
  );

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

  it("keeps a ref without the spaces around it, and its time in UTC however it was written", async () => {
    const test = await publishing([{ ...ARTICLE, externalId: " art-42\n", url: " https://example.test/art-42 ", publishedAt: "2026-06-01T14:00:00+02:00" }]);
    expect(test.entries()[0]?.refs).toEqual([{ ...ARTICLE, url: "https://example.test/art-42" }]);
  });

  it("fails the step when a ref lacks what it is found by, or its time is none", async () => {
    for (const [field, ref] of Object.entries({
      system: { ...ARTICLE, system: "" },
      kind: { ...ARTICLE, kind: " " },
      externalId: { ...ARTICLE, externalId: "" },
      publishedAt: { ...ARTICLE, publishedAt: "yesterday" },
    })) {
      const test = await publishing([ref]);
      const outcome = test.entries()[0]?.outcome;
      expect(outcome, field).toMatchObject({ ok: false, error: { signature: "invalid_external_ref" } });
      expect(outcome?.ok === false && outcome.error.message, field).toContain(`["${field}"]`);
    }
  });

  // @spec INV-WF-066
  it("keeps none of a step that fails after it, also when only its value is too large", async () => {
    const test = await publishing([ARTICLE], new StepError({ signature: "boom", message: "failed after publishing" }));
    expect(test.entries()[0]).toMatchObject({ outcome: { ok: false, error: { signature: "boom" } } });
    expect(test.entries()[0]?.refs).toBeUndefined();
    const tooLarge = await publishing([ARTICLE], Effect.succeed("x".repeat(300_000)));
    expect(tooLarge.entries()[0]).toMatchObject({ outcome: { ok: false, error: { signature: "value_too_large" } } });
    expect(tooLarge.entries()[0]?.refs).toBeUndefined();
  });
});
