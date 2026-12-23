import type { FactoryPayloadField } from "@factorify/application/control-plane/schemas";
import { describe, expect, it } from "vitest";
import { fieldLabel, fieldText, othersIn, type StartValues, startOf, valuesIn, withField, withText, withWay, wrongIn } from "./start-values";

const length: FactoryPayloadField = { key: "lengthSec", label: "Length Sec", type: "number", defaultValue: 30 };
const topic: FactoryPayloadField = { key: "topic", label: "Topic", type: "string" };
const loud: FactoryPayloadField = { key: "loud", label: "Loud", type: "boolean" };
const effort: FactoryPayloadField = { key: "effort", label: "Effort", type: "enum", options: ["low", "high"] };
const fields = [length, topic, loud, effort];

const typed = (from: StartValues, ...texts: ReadonlyArray<readonly [FactoryPayloadField, string]>) => texts.reduce((start, [field, text]) => withField(start, field, text), from);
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
