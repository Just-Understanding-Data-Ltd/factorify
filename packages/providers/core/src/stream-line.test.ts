import { describe, expect, it } from "vitest";
import { readStreamLine } from "./stream-line";

describe("readStreamLine", () => {
  it("returns no events for JSON that is not an object", () => {
    for (const line of ["null", "42", "[1,2]", '"text"', "  "]) {
      expect(readStreamLine(() => undefined, line, "turn", 1)).toEqual({ events: [] });
    }
  });

  it("reads text that is not JSON as part of the answer", () => {
    expect(readStreamLine(() => undefined, "plain words", "turn", 1)).toMatchObject({ assistantDelta: "plain words\n" });
  });
});
