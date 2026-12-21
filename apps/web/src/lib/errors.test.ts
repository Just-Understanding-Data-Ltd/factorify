import { describe, expect, it } from "@effect/vitest";
import { formatErrorMessage, UiError } from "./errors";

describe("formatErrorMessage", () => {
  it("uses a UiError's message", () => {
    expect(formatErrorMessage(new UiError({ code: "Nope", message: "Not allowed." }))).toBe(
      "Not allowed.",
    );
  });

  it("falls back for an Error without a message", () => {
    expect(formatErrorMessage(new Error(""))).toBe("An unexpected error occurred.");
  });

  it("uses a plain error object's message, or a fallback", () => {
    expect(formatErrorMessage({ message: "Quota exceeded.", code: "Quota" })).toBe(
      "Quota exceeded.",
    );
    expect(formatErrorMessage({ message: "" })).toBe("Unable to complete request.");
  });
});
