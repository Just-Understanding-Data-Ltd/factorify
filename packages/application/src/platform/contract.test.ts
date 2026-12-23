import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { listRuns } from "../features/run-telemetry/contract";
import { QueryFlag, QueryPageSize, QueryWholeNumber } from "./contract";

describe("query fields", () => {
  const Query = Schema.Struct({ limit: QueryWholeNumber(50, "How many."), only: QueryFlag("Only some.") });
  const read = (raw: object) => Effect.runPromise(Schema.decodeUnknownEffect(Query)(raw));

  it("reads a whole number leniently, from text or a number, and gives the fallback for anything else", async () => {
    for (const limit of [undefined, "", "abc", "-5", "0", 0, -4]) expect((await read({ limit })).limit, String(limit)).toBe(50);
    expect((await read({})).limit).toBe(50);
    expect((await read({ limit: "2.9" })).limit).toBe(2);
    expect((await read({ limit: 2.9 })).limit).toBe(2);
    expect((await read({ limit: 40 })).limit).toBe(40);
  });

  it("gives no page more than it may hold", async () => {
    const size = (limit?: string) => Effect.runPromise(Schema.decodeUnknownEffect(Schema.Struct({ limit: QueryPageSize(30) }))({ limit }));
    expect(await Promise.all([size("5000"), size("200"), size("7"), size()])).toEqual([{ limit: 200 }, { limit: 200 }, { limit: 7 }, { limit: 30 }]);
  });

  it("reads a flag as set for true and for the text true only", async () => {
    for (const only of [true, "true"]) expect((await read({ only })).only).toBe(true);
    for (const only of [undefined, false, "false", "1", ""]) expect((await read({ only })).only, String(only)).toBe(false);
  });

  it("takes the numbers and booleans an MCP client sends to an operation that HTTP gives text", async () => {
    const input = await Effect.runPromise(Schema.decodeUnknownEffect(listRuns.input)({ limit: 40, rootsOnly: true }));
    expect(input).toMatchObject({ limit: 40, rootsOnly: true, unannotatedOnly: false });
  });
});
