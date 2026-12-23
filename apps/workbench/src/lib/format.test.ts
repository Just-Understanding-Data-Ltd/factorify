import { describe, expect, it } from "vitest";
import { fmtDuration } from "./format";

describe("a duration", () => {
  it("never says 60 seconds", () => {
    expect([null, 250, 59_940, 59_960, 61_000, 119_600].map(fmtDuration)).toEqual(["-", "250ms", "59.9s", "1m 0s", "1m 1s", "2m 0s"]);
  });
});
