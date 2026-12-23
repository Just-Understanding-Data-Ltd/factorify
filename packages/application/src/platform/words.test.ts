import { expect, it } from "vitest";
import { ago, counted, dollars, duration, endedBy, errorText, listed, oneLine, sentence } from "./words";

it.each([
  [0, "a moment"],
  [499, "a moment"],
  [1_000, "1 second"],
  [60_000, "1 minute"],
  [89_400, "89 seconds"],
  [90_000, "2 minutes"],
  [59 * 60_000, "59 minutes"],
  [3_600_000, "1 hour"],
  [85 * 60_000, "85 minutes"],
  [90 * 60_000, "2 hours"],
  [35 * 3_600_000, "35 hours"],
  [36 * 3_600_000, "2 days"],
  [400 * 86_400_000, "400 days"],
])("says %d ms as %s", (ms, text) => {
  expect(duration(ms)).toBe(text);
});

it("says how long ago something was, and never that it is still to come", () => {
  const now = Date.parse("2026-06-01T12:00:00.000Z");
  expect(ago("2026-06-01T11:58:00.000Z", now)).toBe("2 minutes ago");
  expect(ago("2026-06-01T12:00:05.000Z", now)).toBe("a moment ago");
});

it("counts, lists, and says money and long text shortly", () => {
  expect([counted(1, "run"), counted(3, "run"), counted(0, "copy", "copies")]).toEqual(["1 run", "3 runs", "0 copies"]);
  expect([listed([]), listed(["a"]), listed(["a", "b"]), listed(["a", "b", "c"])]).toEqual(["", "a", "a and b", "a, b and c"]);
  expect(listed(["a", "b", "c", "d", "e"], 3)).toBe("a, b, c and 2 more");
  expect([dollars(0), dollars(2_500_000), dollars(1_234)]).toEqual(["$0.00", "$25.00", "$0.01"]);
  expect(oneLine("  first\n\tsecond  line ")).toBe("first second line");
  expect(oneLine("x".repeat(30), 10)).toBe(`${"x".repeat(9)}…`);
});

it("says what went wrong once, and ends a sentence once", () => {
  expect(errorText("Too many\nrequests.", "rate_limit")).toBe("Too many requests (rate_limit)");
  expect([errorText("timeout", "timeout"), errorText(undefined, "timeout"), errorText("It broke", undefined), errorText(undefined, undefined)]).toEqual([
    "timeout",
    "timeout",
    "It broke",
    "it did not say why",
  ]);
  expect([sentence("Too long"), sentence("Too long."), sentence("Why?")]).toEqual(["Too long.", "Too long.", "Why?"]);
});

it("says who stopped a run: whoever asked for it, not who carried it out", () => {
  expect(endedBy("operator", { reason: "Too late" })).toEqual({ who: "operator", why: "Too late" });
  expect(endedBy("operator", {})).toEqual({ who: "operator", why: undefined });
  expect(endedBy("worker:w1", { reason: "cancel_requested", requestedBy: "alice", requestReason: null })).toEqual({ who: "alice", why: undefined });
  expect(endedBy("worker:w1", { reason: "cancel_requested", requestedBy: "alice", requestReason: "Too late" })).toEqual({ who: "alice", why: "Too late" });
  expect(endedBy("alice", { reason: "parent_closed" })).toEqual({ who: "alice", why: "the run above it had ended" });
});
