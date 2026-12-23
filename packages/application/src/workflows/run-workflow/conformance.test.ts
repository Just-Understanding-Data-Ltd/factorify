import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { journalRules } from "@factorify/sdk/journal-rules/testing";
import { useWorkflowTest } from "./testing";
import { openTrial, trialConfig } from "./trial/testing";

useWorkflowTest(() => trialConfig);

describe("the control plane's journal", () => {
  // @spec INV-WF-071, INV-WF-010, INV-WF-021, INV-WF-084, INV-WF-085, INV-WF-086, INV-WF-089, INV-DUR-051
  it.each(journalRules)("$rule", ({ check }) => Effect.runPromise(check(openTrial, (actual, expected, about) => expect(actual, about).toEqual(expected))), 60_000);
});
