import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { type ApprovalRule, type JournalTrial, journalRules, TRIAL } from "./journal-rules/testing";
import { memoryRun } from "./memory-run";

const openTrial = (rule?: ApprovalRule) =>
  Effect.sync((): JournalTrial => {
    const memory = memoryRun({ ...TRIAL, input: null, ...rule });
    return {
      claim: Effect.sync(memory.claim),
      status: Effect.sync(memory.status),
      passTime: (ms) => Effect.sync(() => memory.passTime(ms)),
      signal: (name, value) => Effect.sync(() => memory.answer(name, { ok: true, value })),
      approve: (review) => Effect.sync(() => memory.answer(review, { ok: true, value: { by: "ann", automatic: false } })),
      sendBack: (_, to, note) => Effect.sync(() => memory.rewind(to, note)),
      rerun: Effect.sync(memory.rerun),
      requestCancel: Effect.sync(memory.requestCancel),
    };
  });

describe("the journal in memory", () => {
  // @spec INV-WF-071
  it.each(journalRules)("$rule", ({ check }) => Effect.runPromise(check(openTrial, (actual, expected, about) => expect(actual, about).toEqual(expected))), 20_000);
});
