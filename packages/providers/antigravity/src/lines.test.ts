import { describe, expect, it } from "vitest";
import { readLine } from "./lines";

describe("readLine", () => {
  it("returns no events for JSON that is not an object", () => {
    for (const line of ["null", "42", "[1,2]", '"text"', "  "]) {
      expect(readLine(line, "turn", 1)).toEqual({ events: [] });
    }
  });

  it("reads text that is not JSON as part of the answer", () => {
    expect(readLine("plain words", "turn", 1)).toMatchObject({ assistantDelta: "plain words\n" });
  });

  it("always says why a turn failed", () => {
    for (const error of ["", undefined]) {
      expect(readLine(JSON.stringify({ event: "result", result: { status: "ERROR", error } }), "turn", 1)).toMatchObject({ turnFailed: true, errorMessage: "The agent ended with an error" });
    }
  });
});
