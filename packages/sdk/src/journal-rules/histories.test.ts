/**
 * Random workflows are carried out on the journal in memory while everything goes wrong that can, and must end as they do
 * undisturbed. This searches further, and with the seed that a failure prints it repeats that one:
 *
 *     FIRST_SEED=1 HISTORIES=20000 pnpm exec vitest run packages/sdk/src/journal-rules/histories.test.ts
 */
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { openMemoryHistory, searchHistories } from "./histories/testing";

// @spec INV-WF-002, INV-WF-003, INV-WF-010, INV-WF-038, INV-WF-072
it.effect("a run ends the same whatever goes wrong on the way", () => Effect.gen(function* () {
  expect(yield* searchHistories(openMemoryHistory, 300, "packages/sdk/src/journal-rules/histories.test.ts")).toBe("");
}), { timeout: 86_400_000 });
