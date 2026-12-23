import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { serializeTypedDraftToJson } from "./typed-draft";

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

// Number("") is 0, so clearing a number field in a schedule or arm draft saved 0 (for example a
// zero duration) instead of leaving the factory default in place.
describe("typed payload draft", () => {
  const fields = [
    { key: "durationSec", label: "Duration", type: "number" as const, defaultValue: 30 },
    { key: "topic", label: "Topic", type: "string" as const },
    { key: "loud", label: "Loud", type: "boolean" as const },
  ];
  it("leaves out a cleared number field instead of sending 0", () => {
    expect(parseJson(serializeTypedDraftToJson(fields, { durationSec: "", topic: " ", loud: "true" }))).toEqual({ loud: true });
    expect(parseJson(serializeTypedDraftToJson(fields, { durationSec: "  " }))).toEqual({ loud: false });
  });
  it("keeps typed values and defaults", () => {
    expect(parseJson(serializeTypedDraftToJson(fields, { topic: "Ratios" }))).toEqual({ durationSec: 30, topic: "Ratios", loud: false });
    expect(parseJson(serializeTypedDraftToJson(fields, { durationSec: "0" }))).toEqual({ durationSec: 0, loud: false });
  });
});
