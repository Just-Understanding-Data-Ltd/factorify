import { journalRules, openMemoryTrial } from "./journal-rules/testing";
import { describe, expect, it } from "@effect/vitest";

describe("the journal in memory", () => {
  // @spec INV-WF-071, INV-WF-010, INV-WF-021, INV-WF-084, INV-WF-085, INV-WF-086, INV-WF-089, INV-DUR-051
  it.live.each(journalRules)("$rule", ({ check }) => check(openMemoryTrial, (actual, expected, about) => expect(actual, about).toEqual(expected)), 20_000);
});
