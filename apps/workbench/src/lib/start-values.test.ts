import { describe, expect, it } from "vitest";
import { fieldLabel, fieldText, inputFieldsOf, missingIn, othersIn, type StartField, startFieldsOf, type StartValues, startOf, valuesIn, withField, withText, withWay, wrongIn } from "./start-values";

const length: StartField = { key: "lengthSec", label: "Length Sec", type: "number", defaultValue: 30, isRequired: false };
const topic: StartField = { key: "topic", label: "Topic", type: "string", isRequired: true };
const loud: StartField = { key: "loud", label: "Loud", type: "boolean", isRequired: false };
const effort: StartField = { key: "effort", label: "Effort", type: "enum", options: ["low", "high"], isRequired: false };
const sources: StartField = { key: "sources", label: "Sources", type: "json", isRequired: true, example: ["An example"] };
const fields = [length, topic, loud, effort];

const typed = (from: StartValues, ...texts: ReadonlyArray<readonly [StartField, string]>) => texts.reduce((start, [field, text]) => withField(start, field, text), from);
const shown = (start: StartValues) => fields.map((field) => fieldText(start, field));

describe("what a schedule gives its runs to start with", () => {
  it("is what was filled in, and nothing for a field that was left empty", () => {
    const start = typed(startOf("{}"), [length, "45"], [topic, "Tides"], [loud, "false"], [effort, "high"]);
    expect(valuesIn(start.text)).toEqual({ lengthSec: 45, topic: "Tides", loud: false, effort: "high" });
    expect(shown(start)).toEqual(["45", "Tides", "false", "high"]);
    // Zero is a value. An emptied field is none, and is not zero either.
    expect(valuesIn(typed(start, [length, "0"], [topic, " "], [loud, ""], [effort, ""]).text)).toEqual({ lengthSec: 0 });
    expect(valuesIn(typed(start, [length, " "]).text)).not.toHaveProperty("lengthSec");
    expect(shown(startOf("{}"))).toEqual(["", "", "", ""]);
  });

  it("shows the same as fields and as JSON", () => {
    const start = withText(startOf("{}"), '{ "topic": "Tides", "lengthSec": 20 }');
    expect(shown(start)).toEqual(["20", "Tides", "", ""]);
    expect(valuesIn(typed(start, [topic, "Moons"]).text)).toEqual({ topic: "Moons", lengthSec: 20 });
  });

  it("keeps what the factory does not name, and says that it is sent", () => {
    const start = startOf('{"audience":"sailors","topic":{"title":"Tides"},"effort":"low"}');
    expect(othersIn(start, fields)).toEqual(["audience", "topic"]);
    expect(valuesIn(typed(start, [effort, "high"]).text)).toEqual({ audience: "sailors", topic: { title: "Tides" }, effort: "high" });
    expect(othersIn(startOf("{}"), fields)).toEqual([]);
  });

  it("does not touch what was saved until something is changed", () => {
    const saved = '{"b": 1,\n "a": 2}';
    expect(startOf(saved)).toMatchObject({ way: "fields", text: saved });
    expect(withWay(withWay(startOf(saved), "json"), "fields").text).toBe(saved);
  });

  it("keeps a number as it is typed, and what is not one, until it is put right", () => {
    expect(fieldText(typed(startOf("{}"), [length, "1.0"]), length)).toBe("1.0");
    const start = typed(startOf("{}"), [topic, "Tides"], [length, "12 or so"]);
    expect(wrongIn(start, fields)).toEqual({ lengthSec: "Give a number" });
    expect(valuesIn(start.text)).toEqual({ topic: "Tides" });
    // Over to the JSON and back, which has no place for it.
    const back = withWay(withText(withWay(start, "json"), '{"topic":"Moons"}'), "fields");
    expect([fieldText(back, length), fieldText(back, topic)]).toEqual(["12 or so", "Moons"]);
    // The JSON says a number for it: that is what counts.
    expect(fieldText(withText(start, '{"lengthSec":5}'), length)).toBe("5");
    // A number that was taken out of the JSON does not come back.
    expect(fieldText(withText(typed(startOf("{}"), [length, "5"]), "{}"), length)).toBe("");
  });

  it("takes a list or an object as JSON, as it was typed", () => {
    const start = typed(startOf("{}"), [sources, '[ "Tides" ]']);
    expect(valuesIn(start.text)).toEqual({ sources: ["Tides"] });
    expect([fieldText(start, sources), othersIn(start, [sources]), wrongIn(start, [sources])]).toEqual(['[ "Tides" ]', [], {}]);
    expect(fieldText(startOf('{"sources":["Tides"]}'), sources)).toBe('[\n  "Tides"\n]');
    // While it is typed it is nothing that could be sent, and is not lost by a look at the JSON of all.
    const half = typed(start, [sources, '["Tides"']);
    expect([valuesIn(half.text), wrongIn(half, [sources])]).toEqual([{}, { sources: "This is not valid JSON" }]);
    expect(fieldText(withWay(withText(withWay(half, "json"), '{"topic":"Moons"}'), "fields"), sources)).toBe('["Tides"');
    // Once it can be sent, the JSON of all has the last word.
    expect(fieldText(withText(start, "{}"), sources)).toBe("");
    expect(valuesIn(typed(start, [sources, "null"]).text)).toEqual({ sources: null });
  });

  it("shows no text in the field of one factory that was typed for something else of another", () => {
    const start = typed(startOf("{}"), [{ ...topic, type: "number" }, "a few"]);
    expect([fieldText(start, topic), wrongIn(start, [topic]), missingIn(start, [topic])]).toEqual(["", {}, [topic]]);
  });

  it("asks for what the workflow reads of a run, and then for what an arm can set", () => {
    const audience = { key: "audience", label: "Audience", type: "string" } as const;
    const words = { key: "words", label: "Words", type: "number" } as const;
    const inputFields = [topic, { ...audience, isRequired: false }];
    const payloadFields = [{ ...audience, defaultValue: "sailors" }, words];
    expect(startFieldsOf({ inputFields, payloadFields })).toEqual([...inputFields, { ...words, isRequired: false }]);
    // An older control plane knows only what an arm can set.
    expect(startFieldsOf({ payloadFields })).toEqual([{ ...audience, defaultValue: "sailors", isRequired: false }, { ...words, isRequired: false }]);
    expect(startFieldsOf(undefined)).toEqual([]);
  });

  it("asks for what the workflow reads of a run by hand, and for whatever else a run was given, by the kind of its value", () => {
    const given = { maxWords: 120, topic: "Tides", voiceURL: "x", "reader-level": 'a'.repeat(61), script: "One.\nTwo.", loud: false, sources: ["a"], style: null };
    const asked = inputFieldsOf({ inputFields: [topic] }, given);
    expect(asked.map(({ key, label, type, isLong }) => [key, fieldLabel({ ...topic, label }), type, isLong])).toEqual([
      ["topic", "Topic", "string", false], ["maxWords", "Max words", "number", false], ["voiceURL", "Voice URL", "string", false], ["reader-level", "Reader level", "string", true],
      ["script", "Script", "string", true], ["loud", "Loud", "boolean", false], ["sources", "Sources", "json", false], ["style", "Style", "json", false],
    ]);
    expect(asked.map(({ isRequired }) => isRequired)).toEqual([true, ...Array.from({ length: 7 }, () => false)]);
    expect(othersIn(startOf(JSON.stringify(given)), asked)).toEqual([]);
    expect([inputFieldsOf(undefined, {}), inputFieldsOf({ inputFields: [topic] }, {})]).toEqual([[], [{ ...topic, isLong: false }]]);
  });

  it("says what a run cannot do without that nobody gave yet", () => {
    const needed = [topic, sources, { ...loud, isRequired: true }, effort];
    expect(missingIn(startOf("{}"), needed).map(({ key }) => key)).toEqual(["topic", "sources", "loud"]);
    // No is a value, and what is wrong is said at its field.
    expect(missingIn(typed(startOf("{}"), [topic, "Tides"], [sources, '["Tides"'], [loud, "false"]), needed)).toEqual([]);
    expect(missingIn(withText(startOf("{}"), "{"), needed)).toEqual([]);
  });

  it("calls its fields as a sentence would", () => {
    expect(["Length Sec", "Reasoning Effort", "Voice URL", "Topic"].map((label) => fieldLabel({ ...topic, label }))).toEqual(["Length sec", "Reasoning effort", "Voice URL", "Topic"]);
  });

  it("stays JSON while that has a mistake, with what was typed", () => {
    const broken = withText(withWay(startOf("{}"), "json"), '{"topic": ');
    expect(valuesIn(broken.text)).toBeUndefined();
    expect(withWay(broken, "fields")).toBe(broken);
    expect(startOf("[1]").way).toBe("json");
    expect(valuesIn("  ")).toEqual({});
  });
});
