import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { acceptedBy } from "@factorify/sdk/protocol";
import { inputFieldsOf } from "./input-fields";

const fieldsFor = <A, I>(input: Schema.Codec<A, I>) => {
  const accepted = acceptedBy(input);
  return inputFieldsOf(accepted ? { input: accepted } : {});
};

describe("what a run of a factory is given", () => {
  it("is a field for each thing that its workflow names, with what it says of it and whether a run can do without", () => {
    const Source = Schema.Struct({ url: Schema.String, pages: Schema.optionalKey(Schema.Int) });
    const Article = Schema.Struct({
      topic: Schema.String.annotate({ description: "What it is about", examples: ["Tides"] }),
      audience: Schema.optionalKey(Schema.String.annotate({ default: "everybody", examples: ["sailors"] })),
      wordCount: Schema.optional(Schema.Int),
      tone: Schema.Literals(["direct", "dry"]),
      sources: Schema.Array(Source).annotate({ description: "Pages to take the facts from" }),
    });
    expect(fieldsFor(Article)).toEqual([
      { key: "topic", label: "Topic", type: "string", description: "What it is about", isRequired: true, defaultValue: "Tides", example: "Tides" },
      { key: "audience", label: "Audience", type: "string", isRequired: false, defaultValue: "everybody", example: "sailors" },
      { key: "wordCount", label: "Word Count", type: "number", isRequired: false, example: 1 },
      { key: "tone", label: "Tone", type: "enum", options: ["direct", "dry"], isRequired: true, example: "direct" },
      { key: "sources", label: "Sources", type: "json", description: "Pages to take the facts from", isRequired: true, example: [{ url: "An example" }] },
    ]);
  });

  it("is not known of a workflow that does not say, or that takes no object", () => {
    expect(inputFieldsOf({})).toEqual([]);
    expect(fieldsFor(Schema.String)).toEqual([]);
  });

  it("comes with an example of each that fits as far as is known, or with none", () => {
    interface Part {
      readonly name: string;
      readonly parts: ReadonlyArray<Part>;
    }
    const Part = Schema.Struct({ name: Schema.String, parts: Schema.Array(Schema.suspend((): Schema.Codec<Part> => Part)) }).annotate({ identifier: "Part" });
    const examples = fieldsFor(
      Schema.Struct({
        minutes: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 5, maximum: 90 }))),
        share: Schema.Number,
        size: Schema.Literals([16, 24]),
        loud: Schema.Boolean,
        note: Schema.NullOr(Schema.String),
        pair: Schema.Tuple([Schema.String, Schema.Int]),
        labels: Schema.Record(Schema.String, Schema.String),
        either: Schema.Union([Schema.Struct({ file: Schema.String }), Schema.String]),
        part: Part,
        anything: Schema.Json,
        long: Schema.String.pipe(Schema.check(Schema.isMinLength(40))),
        code: Schema.String.pipe(Schema.check(Schema.isUUID())),
      }),
    ).map(({ key, example }) => [key, example]);
    expect(Object.fromEntries(examples)).toEqual({
      minutes: 5,
      share: 1,
      size: 16,
      loud: true,
      note: "An example",
      pair: ["An example", 1],
      labels: {},
      either: { file: "An example" },
      part: { name: "An example", parts: [{ name: "An example", parts: [] }] },
      anything: "An example",
      long: undefined,
      code: undefined,
    });
  });
});
