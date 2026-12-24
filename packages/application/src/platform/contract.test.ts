import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { listRuns } from "../features/run-telemetry/contract";
import { QueryFlag, QueryPageSize, QueryWholeNumber } from "./contract";

describe("query fields", () => {
  const Query = Schema.Struct({ limit: QueryWholeNumber(50, "How many."), only: QueryFlag("Only some.") });
  const read = (raw: object) => Schema.decodeUnknownEffect(Query)(raw);

  it.effect("reads a whole number leniently, from text or a number, and gives the fallback for anything else", () => Effect.gen(function* () {
    for (const limit of [undefined, "", "abc", "-5", "0", 0, -4]) expect((yield* read({ limit })).limit, String(limit)).toBe(50);
    expect((yield* read({})).limit).toBe(50);
    expect((yield* read({ limit: "2.9" })).limit).toBe(2);
    expect((yield* read({ limit: 2.9 })).limit).toBe(2);
    expect((yield* read({ limit: 40 })).limit).toBe(40);
  }));

  it.effect("gives no page more than it may hold", () => Effect.gen(function* () {
    const size = (limit?: string) => Schema.decodeUnknownEffect(Schema.Struct({ limit: QueryPageSize(30) }))({ limit });
    expect(yield* Effect.all([size("5000"), size("200"), size("7"), size()], { concurrency: "unbounded" })).toEqual([{ limit: 200 }, { limit: 200 }, { limit: 7 }, { limit: 30 }]);
  }));

  it.effect("reads a flag as set for true and for the text true only", () => Effect.gen(function* () {
    for (const only of [true, "true"]) expect((yield* read({ only })).only).toBe(true);
    for (const only of [undefined, false, "false", "1", ""]) expect((yield* read({ only })).only, String(only)).toBe(false);
  }));

  it.effect("takes the numbers and booleans an MCP client sends to an operation that HTTP gives text", () => Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(listRuns.input)({ limit: 40, rootsOnly: true });
    expect(input).toMatchObject({ limit: 40, rootsOnly: true, unannotatedOnly: false });
  }));
});
