import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { acceptedBy } from "@factorify/sdk/protocol";
import { payloadFieldsOf } from "./payload-schema";

describe("the settings offered for a new arm", () => {
  it("are those for its agents, without a value, when nobody knows of others", () => {
    expect(payloadFieldsOf({}, []).map(({ key, defaultValue }) => [key, defaultValue])).toEqual([
      ["provider", undefined],
      ["model", undefined],
      ["reasoning", undefined],
    ]);
  });

  const arms = ['{"tone":"dry","model":"large","role":"explore","configHash":"ab"}', '{"tone":"warm","maxWords":300,"openEnd":true,"agents":{},"note":null}', "[]", "{"];

  it("also are what the factory's arms set already, but not what an arm says about itself", () => {
    expect(payloadFieldsOf({}, arms).slice(3)).toEqual([
      { key: "tone", label: "Tone", type: "string", defaultValue: "dry" },
      { key: "maxWords", label: "Max Words", type: "number", defaultValue: 300 },
      { key: "openEnd", label: "Open End", type: "boolean", defaultValue: true },
    ]);
  });

  // @spec INV-WF-128
  it("are those that its workflow declares, once it does, with their choices and what it says of them, and no guess beside them", () => {
    const Tone = Schema.Literals(["direct", "dry"]).annotate({ description: "How the text sounds" });
    const settings = acceptedBy(
      Schema.Struct({
        tone: Tone,
        maxWords: Schema.optionalKey(Schema.Int),
        pace: Schema.optional(Schema.Number),
        columns: Schema.Literals([1, 2, 3]),
        openEnd: Schema.Boolean,
        greeting: Schema.String.annotate({ identifier: "Greeting" }),
        // A form of texts, numbers and choices has no field for these.
        colours: Schema.Array(Schema.String),
        either: Schema.Literals(["auto", 1]),
      }),
    );
    expect(payloadFieldsOf({ settings }, arms).slice(3)).toEqual([
      { key: "tone", label: "Tone", type: "enum", options: ["direct", "dry"], description: "How the text sounds", defaultValue: "dry" },
      { key: "maxWords", label: "Max Words", type: "number", defaultValue: 300 },
      { key: "pace", label: "Pace", type: "number" },
      { key: "columns", label: "Columns", type: "number", description: "One of 1, 2, 3" },
      { key: "openEnd", label: "Open End", type: "boolean", defaultValue: true },
      { key: "greeting", label: "Greeting", type: "string" },
    ]);
    // What it is when it is left out comes before what an arm set it to.
    const usual = { type: "string", description: "Where it is read", default: "at home" } as const;
    const words = { anyOf: [{ type: "integer" }, { type: "null" }], default: null } as const;
    expect(payloadFieldsOf({ settings: { schema: { properties: { tone: usual, maxWords: words } }, definitions: {} } }, arms).slice(3)).toEqual([
      { key: "tone", label: "Tone", type: "string", description: "Where it is read", defaultValue: "at home" },
      { key: "maxWords", label: "Max Words", type: "number", defaultValue: 300 },
    ]);
    // One that declares none has none.
    expect(payloadFieldsOf({ settings: acceptedBy(Schema.Struct({})) }, arms)).toHaveLength(3);
  });
});
