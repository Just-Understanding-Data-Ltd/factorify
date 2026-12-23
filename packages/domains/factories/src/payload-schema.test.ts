import { describe, expect, it } from "vitest";
import { inferPayloadFields } from "./payload-schema";

describe("the settings offered for a new arm", () => {
  it("are those for its agents, without a value, when the factory has no arms", () => {
    expect(inferPayloadFields([]).map(({ key, defaultValue }) => [key, defaultValue])).toEqual([
      ["provider", undefined],
      ["model", undefined],
      ["reasoning", undefined],
    ]);
  });

  it("also are what the factory's arms set already, but not what an arm says about itself", () => {
    const arms = ['{"tone":"dry","model":"large","role":"explore","configHash":"ab"}', '{"tone":"warm","maxWords":300,"openEnd":true,"agents":{},"note":null}', "[]", "{"];
    expect(inferPayloadFields(arms).slice(3)).toEqual([
      { key: "tone", label: "Tone", type: "string", defaultValue: "dry" },
      { key: "maxWords", label: "Max Words", type: "number", defaultValue: 300 },
      { key: "openEnd", label: "Open End", type: "boolean", defaultValue: true },
    ]);
  });
});
