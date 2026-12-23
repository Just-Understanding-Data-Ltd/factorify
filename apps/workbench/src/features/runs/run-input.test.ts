import { Option } from "effect";
import { describe, expect, it } from "vitest";
import { fieldName, fieldsOf, inputIn, inputOf, wrongWith } from "./run-input";

describe("what a run is given, as the fields of a form", () => {
  const input = { topic: "Tides", script: "The moon pulls.\nThe sea follows.", words: 120, urgent: true, sources: ["a", "b"] };

  it("has a field for each value, of its own kind, and gives the same input back", () => {
    expect(fieldsOf(input).map(({ key, kind }) => `${key}: ${kind}`)).toEqual(["topic: line", "script: text", "words: number", "urgent: yes-no", "sources: json"]);
    expect(inputOf(fieldsOf(input))).toEqual(input);
  });

  it("leaves out what is blank", () => {
    expect(inputOf(fieldsOf(input).map((field) => (field.key === "topic" ? field : { ...field, value: " " })))).toEqual({ topic: "Tides" });
  });

  it("says what can't be read, and keeps what was typed", () => {
    const typed = [
      { key: "words", kind: "number" as const, value: "a few" },
      { key: "sources", kind: "json" as const, value: "[1" },
      { key: "topic", kind: "line" as const, value: "[1" },
    ];
    expect(typed.map(wrongWith)).toEqual(["Not a number", "Not valid JSON", null]);
    expect(inputOf(typed)).toEqual({ words: "a few", sources: "[1", topic: "[1" });
  });

  it("can be written as one text of JSON, where nothing at all is an empty input", () => {
    expect([JSON.stringify(input), "", "[1]", "{"].map((text) => Option.getOrNull(inputIn(text)))).toEqual([input, {}, null, null]);
  });

  it("is named in words", () => {
    expect(["topic", "maxWords", "reader_level", "voice-over"].map(fieldName)).toEqual(["Topic", "Max words", "Reader level", "Voice over"]);
  });
});
