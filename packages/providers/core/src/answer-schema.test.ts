import { describe, expect, it } from "@effect/vitest";
import type { Schema } from "effect";
import { schemaToHoldTo } from "./answer-schema";

const text = { type: "string" };
const object = (properties: Schema.JsonObject, more: Schema.JsonObject = {}): Schema.JsonObject => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false, ...more });

describe("the schema an agent's program is held to", () => {
  it("is that of the answer, when every program can read it", () => {
    const Node = { $ref: "#/$defs/Node" };
    for (const schema of [
      object({ city: { ...text, description: "A town", minLength: 1 }, score: { type: "integer", minimum: 1, maximum: 10 } }),
      object({ kind: { type: "string", enum: ["a", "b"] }, note: { anyOf: [text, { type: "null" }] } }),
      object({ first: Node }, { $defs: { Node: object({ of: { type: "array", items: Node, minItems: 1 } }) } }),
      { type: "object", additionalProperties: { type: "number" } },
      // Names of fields, not words of the schema.
      object({ not: text, prefixItems: text }),
    ]) {
      expect(schemaToHoldTo(schema)).toEqual(schema);
    }
  });

  it("has a list of so many in place of one whose places are said one by one", () => {
    const count = { type: "integer" };
    const held = (field: Schema.JsonObject) => schemaToHoldTo(object({ field, prefixItems: text }));
    const holdsTo = (field: Schema.JsonObject) => object({ field, prefixItems: text });
    const three = { type: "array", prefixItems: [text, text, text], minItems: 3, maxItems: 3 };
    expect(held(three)).toEqual(holdsTo({ type: "array", items: text, minItems: 3, maxItems: 3 }));
    expect(held({ type: "array", prefixItems: [text], items: text, minItems: 1 })).toEqual(holdsTo({ type: "array", items: text, minItems: 1 }));
    expect(held({ type: "array", prefixItems: [text, count], items: false, minItems: 2 })).toEqual(holdsTo({ type: "array", items: { anyOf: [text, count] }, minItems: 2, maxItems: 2 }));
    expect(held({ type: "array", items: { anyOf: [text, three] } })).toEqual(holdsTo({ type: "array", items: { anyOf: [text, { type: "array", items: text, minItems: 3, maxItems: 3 }] } }));
    expect(schemaToHoldTo(object({ a: { $ref: "#/$defs/A" } }, { $defs: { A: three } }))).toMatchObject({ $defs: { A: { items: text } } });
  });

  it("is what a schema with a name says, and not only a reference to it", () => {
    const Tree = object({ of: { type: "array", items: { $ref: "#/$defs/Tree" } } });
    expect(schemaToHoldTo({ $ref: "#/$defs/Tree", $defs: { Tree } })).toEqual({ ...Tree, $defs: { Tree } });
  });

  it("is none when the answer is no object, which a tool's input has to be", () => {
    const one = object({ a: text });
    for (const schema of [text, { type: "array", items: text }, { anyOf: [one, one] }, { ...one, anyOf: [one] }, { $ref: "#/$defs/Text", $defs: { Text: text } }, { $ref: "#/$defs/Gone", $defs: { One: one } }]) {
      expect(schemaToHoldTo(schema), JSON.stringify(schema)).toBeUndefined();
    }
    expect(schemaToHoldTo(undefined)).toBeUndefined();
  });

  it("is none when a program would refuse the turn for something in it, however deep", () => {
    // Nothing is said of what comes after the two.
    const open = { type: "array", prefixItems: [text, text], minItems: 2 };
    for (const field of [open, { type: "array" }, { not: text }, { type: ["string", "null"] }, { type: "array", items: { anyOf: [text, open] } }]) {
      expect(schemaToHoldTo(object({ field })), JSON.stringify(field)).toBeUndefined();
      expect(schemaToHoldTo(object({ a: { $ref: "#/$defs/A" } }, { $defs: { A: field } })), JSON.stringify(field)).toBeUndefined();
    }
    expect(schemaToHoldTo(object({ "is it good?": text }))).toBeUndefined();
  });
});
