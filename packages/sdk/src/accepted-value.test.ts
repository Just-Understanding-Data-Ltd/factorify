import { Effect, Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { acceptedBy, alternativesOf, fieldsOf, inPart, jsonSchemaOf, whyItDoesNotFit } from "./accepted-value";

interface Tree {
  readonly name: string;
  readonly under: ReadonlyArray<Tree>;
}
const Tree = Schema.Struct({ name: Schema.String, under: Schema.Array(Schema.suspend((): Schema.Codec<Tree> => Tree)) }).annotate({ identifier: "Tree" });

const Page = Schema.Struct({ a: Schema.String, b: Schema.optional(Schema.Number) });
/** A signal's schema, with what is said of a value at the door and by the workflow that reads it. */
const waitsFor = <A, I>(name: string, schema: Schema.Codec<A, I>) => {
  const accepts = acceptedBy(schema);
  const read = Schema.decodeUnknownOption(Schema.toCodecJson(schema));
  return {
    name,
    accepts,
    why: (value: Schema.Json) => accepts && whyItDoesNotFit(accepts, value),
    canRead: (value: Schema.Json) => Option.isSome(read(value)),
  };
};

/** From the plain to the odd. */
const WAITS = [
  waitsFor("text", Schema.String),
  waitsFor("number", Schema.Number),
  waitsFor("whole", Schema.Int),
  waitsFor("nothing", Schema.Null),
  waitsFor("anything", Schema.Json),
  waitsFor("date", Schema.Date),
  waitsFor("big", Schema.BigInt),
  waitsFor("bytes", Schema.Uint8Array),
  waitsFor("long", Schema.String.pipe(Schema.check(Schema.isMinLength(3)))),
  waitsFor("short", Schema.String.pipe(Schema.check(Schema.isMaxLength(3)))),
  waitsFor("coded", Schema.String.pipe(Schema.check(Schema.isPattern(/^ab$/)))),
  waitsFor("even", Schema.String.pipe(Schema.check(Schema.makeFilter((text: string) => text.length % 2 === 0)))),
  waitsFor("chosen", Schema.Literals(["a", "b", 1])),
  waitsFor("maybe", Schema.Option(Schema.String)),
  waitsFor("page", Page),
  waitsFor("bare", Schema.Struct({})),
  waitsFor("small", Page.pipe(Schema.check(Schema.isMaxProperties(1)))),
  waitsFor("brief", Page.pipe(Schema.check(Schema.isPropertyNames(Schema.String.pipe(Schema.check(Schema.isMaxLength(2))))))),
  waitsFor("table", Schema.Record(Schema.String, Schema.Number)),
  waitsFor("pair", Schema.Tuple([Schema.String, Schema.Number])),
  waitsFor("list", Schema.Array(Schema.Number).pipe(Schema.check(Schema.isUnique()))),
  waitsFor("either", Schema.Union([Schema.Struct({ a: Schema.BigInt }), Schema.Struct({ a: Schema.TemplateLiteral(["x", Schema.String]) })], { mode: "oneOf" })),
  waitsFor("tree", Tree),
];
const VALUES: ReadonlyArray<Schema.Json> = [
  null, true, 0, 1, 1.5, -1e300, 2 ** 60, "", "a", "ab", "abc", "👍👍", "NaN", "12", "2026-01-01", "AAAA",
  [], [1, 1], [1, 2], ["a", 1], ["a", 1, 2],
  {}, { a: null }, { a: "x" }, { a: "12" }, { a: "x", b: 1 }, { a: "x", b: null }, { a: "x", extra: 1, more: 2 }, { a: 1, b: "NaN" },
  { _tag: "None" }, { _tag: "Some", value: "s" }, { _tag: "Some" }, { name: "x", under: [{ name: "y", under: [] }] }, { name: "x", under: [{ name: 1, under: [] }] },
];

describe("what a signal's wait accepts", () => {
  // @spec INV-DUR-052
  it.each(WAITS)("never refuses what the workflow can read: $name", ({ accepts, why, canRead }) => {
    const right = VALUES.filter(canRead);
    expect(right).not.toEqual([]);
    expect(accepts).toBeDefined();
    expect(right.filter((value) => why(value) !== undefined)).toEqual([]);
  });

  // @spec INV-DUR-052
  it("says why a value does not fit", () => {
    expect(waitsFor("whole", Schema.Int).why("seven")).toBe("Expected number");
    expect(waitsFor("page", Page).why({ b: 1 })).toBe('Missing key at ["a"]');
    expect(waitsFor("tree", Tree).why({ name: "x", under: [{ name: 1, under: [] }] })).toContain('at ["under"][0]["name"]');
    expect(waitsFor("big", Schema.BigInt).why(12)).toBe("Expected string");
  });

  it("says all that is wrong at once, but no more of it than anybody reads", () => {
    expect(waitsFor("page", Page).why({ b: "two" })).toBe('Missing key at ["a"], Expected number at ["b"]');
    expect(waitsFor("maybe", Schema.NullOr(Schema.Number)).why(true)).toBe("Expected number | null");
    const list = waitsFor("list", Schema.Array(Schema.Number)).why(Array.from({ length: 40 }, () => "x"));
    expect(list).toMatch(/^Expected number at \[0\], .* at \[4\], and 35 more$/);
  });
});

const accepted = <A, I>(schema: Schema.Codec<A, I>) => acceptedBy(schema) ?? { schema: {}, definitions: {} };
/** What is said of each field, by its name. */
const saidOf = <A, I>(schema: Schema.Codec<A, I>) => Object.fromEntries(fieldsOf(accepted(schema)).map(({ name, schema: { description } }) => [name, description]));

describe("the fields of an object", () => {
  const Topic = Schema.Struct({ topic: Schema.String, words: Schema.optionalKey(Schema.Finite) });

  it("are named with what each takes, also when the object has a name of its own", () => {
    const fields = [
      { name: "topic", schema: { type: "string" }, isRequired: true },
      { name: "words", schema: { type: "number" }, isRequired: false },
    ];
    expect(fieldsOf(accepted(Topic))).toEqual(fields);
    expect(fieldsOf(accepted(Topic.annotate({ identifier: "Topic" })))).toEqual(fields);
    // So is one whose schema has a name of its own.
    expect(fieldsOf(accepted(Schema.Struct({ topic: Schema.String.annotate({ identifier: "Name" }) })))).toEqual([{ name: "topic", schema: { type: "string" }, isRequired: true }]);
    // Whatever else is accepted has no fields that anybody could name.
    for (const schema of [Schema.String, Schema.Json, Schema.Struct({}), Schema.Record(Schema.String, Schema.String), Schema.Union([Topic, Schema.String])]) {
      expect(fieldsOf(accepted(schema))).toEqual([]);
    }
  });

  it("say what is written of them, whatever stands for them in JSON", () => {
    const said = (description: string) => ({ description });
    const Shot = Schema.Struct({
      seconds: Schema.Number.annotate(said("How long")),
      at: Schema.optional(Schema.Date.annotate(said("When"))),
      share: Schema.NullOr(Schema.Number.annotate(said("How much"))),
      look: Schema.String.annotate(said("How it looks")).pipe(Schema.withDecodingDefaultKey(Effect.succeed("warm"))),
      size: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(3))).annotate(said("How large")),
      // The words of one kind are not those of the other.
      either: Schema.Union([Schema.Number.annotate(said("A number")), Schema.Boolean]),
      plain: Schema.Number,
    });
    const words = { seconds: "How long", at: "When", share: "How much", look: "How it looks", size: "How large", either: undefined, plain: undefined };
    expect(saidOf(Shot)).toEqual(words);
    expect(saidOf(Shot.annotate({ identifier: "Shot" }))).toEqual(words);
    // It is said once where JSON Schema has it already, and a field that is called something else in JSON is left as it is.
    expect(accepted(Schema.Struct({ note: Schema.optional(Schema.String.annotate(said("Why"))) })).schema.properties).toEqual({ note: { anyOf: [{ type: "string", description: "Why" }, { type: "null" }] } });
    expect(saidOf(Schema.Struct({ a: Schema.Number.annotate(said("A")), b: Schema.Number }).pipe(Schema.encodeKeys({ a: "b", b: "a" })))).toEqual({ a: undefined, b: undefined });
  });

  it("can be asked about before all of them are there", () => {
    for (const whole of [accepted(Topic), accepted(Topic.annotate({ identifier: "Topic" }))]) {
      expect(whyItDoesNotFit(whole, {})).toBe('Missing key at ["topic"]');
      expect(whyItDoesNotFit(inPart(whole), {})).toBeUndefined();
      expect(whyItDoesNotFit(inPart(whole), { words: "many" })).toBe('Expected number at ["words"]');
    }
    expect(whyItDoesNotFit(inPart(accepted(Schema.String)), 3)).toBe("Expected string");
  });
});

describe("what is accepted, for whoever reads it", () => {
  const Name = Schema.String.annotate({ identifier: "Name" });

  it("is one JSON Schema with its definitions, and an object where no field is known", () => {
    expect(jsonSchemaOf(accepted(Schema.String))).toEqual({ type: "string" });
    expect(jsonSchemaOf(accepted(Name))).toEqual({ $ref: "#/$defs/Name", $defs: { Name: { type: "string" } } });
    expect(jsonSchemaOf(accepted(Schema.Struct({}).annotate({ description: "Nothing" })))).toEqual({ type: "object", description: "Nothing" });
  });

  it("says of a number just that, however deep it is, and not the words for those that JSON lacks", () => {
    const Page = Schema.Struct({ length: Schema.Number.annotate({ description: "In words" }), parts: Schema.Array(Schema.Struct({ share: Schema.optional(Schema.Number) })) });
    const size = { type: "number", description: "In words" };
    const parts = { type: "array", items: { type: "object", properties: { share: { anyOf: [{ type: "number" }, { type: "null" }] } }, additionalProperties: true } };
    const page = { type: "object", properties: { length: size, parts }, required: ["length", "parts"], additionalProperties: true };
    expect(jsonSchemaOf(accepted(Schema.Number))).toEqual({ type: "number" });
    expect(jsonSchemaOf(accepted(Page))).toEqual(page);
    expect(jsonSchemaOf(accepted(Page.annotate({ identifier: "Page" })))).toEqual({ $ref: "#/$defs/Page", $defs: { Page: page } });
    expect(jsonSchemaOf(accepted(Schema.Int.annotate({ description: "How many" })))).toEqual({ type: "integer", description: "How many" });
    // Bounds and words that somebody asked for are there, and so is a value that only looks like a schema.
    expect(jsonSchemaOf(accepted(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 5 })))))).toEqual({ type: "integer", minimum: 1, maximum: 5 });
    expect(jsonSchemaOf(accepted(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(3)))))).toEqual({ type: "integer", exclusiveMinimum: 3 });
    expect(jsonSchemaOf(accepted(Schema.Literals(["NaN", "none"])))).toEqual({ type: "string", enum: ["NaN", "none"] });
    const odd = { default: { anyOf: [{ a: 1 }] }, properties: { anyOf: { type: "string" }, minimum: { type: "null" } } };
    expect(jsonSchemaOf({ schema: odd, definitions: {} })).toEqual(odd);
  });

  it("is taken apart where it is a choice, without the words for numbers that JSON lacks", () => {
    const kinds = <A, I>(schema: Schema.Codec<A, I>) => alternativesOf(accepted(schema));
    expect(kinds(Schema.String)).toEqual([{ type: "string" }]);
    expect(kinds(Schema.Number)).toEqual([{ type: "number" }]);
    expect(kinds(Schema.Union([Name, Schema.NullOr(Schema.Literals(["a", 1]))]))).toEqual([{ type: "string" }, { type: "string", enum: ["a"] }, { type: "number", enum: [1] }, { type: "null" }]);
    expect(kinds(Schema.Union([Name, Schema.Boolean]).annotate({ identifier: "Either" }))).toEqual([{ type: "string" }, { type: "boolean" }]);
  });
});
