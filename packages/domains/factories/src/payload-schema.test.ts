import { describe, expect, it } from "vitest";
import { inferPayloadFieldsForFactory } from "./payload-schema";

describe("the settings offered for an arm", () => {
  const offered = (outputType: string) => inferPayloadFieldsForFactory({ outputType }).map(({ key }) => key);

  it.each([
    ["video/quicktime", ["durationSec", "aspectRatio"]],
    ["audio/wav", ["durationSec"]],
    ["image/jpeg", ["slideCount", "aspectRatio"]],
    ["application/vnd.openxmlformats-officedocument.presentationml.presentation", ["slideCount", "aspectRatio"]],
    ["application/pdf", ["wordCount", "includeSummary"]],
  ])("go by what its factory makes: %s", (outputType, own) => {
    expect(offered(outputType)).toEqual(["codingProvider", "model", "temperature", "hookStyle", ...own]);
  });
});
