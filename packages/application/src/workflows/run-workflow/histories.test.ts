/**
 * Random workflows are carried out on the control plane while everything goes wrong that can, and must end as they do
 * undisturbed. This searches further, and with the seed that a failure prints it repeats that one:
 *
 *     FIRST_SEED=1 HISTORIES=20000 pnpm exec vitest run packages/application/src/workflows/run-workflow/histories.test.ts
 */
import { Effect } from "effect";
import { expect, it } from "vitest";
import { searchHistories } from "@factorify/sdk/journal-rules/histories/testing";
import { openHistory } from "./histories/testing";
import { useWorkflowTest } from "./testing";
import { trialConfig } from "./trial/testing";

useWorkflowTest(() => trialConfig);

// @spec INV-WF-007, INV-WF-013, INV-WF-017, INV-WF-019, INV-WF-020, INV-WF-021, INV-WF-029, INV-WF-038, INV-WF-072, INV-DUR-003, INV-DUR-011, INV-DUR-075
it("a run ends the same whatever goes wrong on the way", { timeout: 86_400_000 }, async () => {
  expect(await Effect.runPromise(searchHistories(openHistory, 100, "packages/application/src/workflows/run-workflow/histories.test.ts"))).toBe("");
});
