import type { Schema } from "effect";
import { promptChars } from "@factorify/optimizer/proposal";
import { describe, expect, it } from "vitest";
import { workflowJournal } from "@domains/factory-runs/schema";
import { createWorkflowJournalFactory } from "@domains/factory-runs/testing";
import { openTestDb } from "@factorify/testing/testing";
import { exampleOf, lastFindings, traceOf } from "./run-evidence";

const run = { id: "r1", title: "A film" };
const ended = (value: Schema.Json) => ({ outcome: { ok: true as const, value } });
const judged = (...evidence: ReadonlyArray<string>) => ended({ note: "A note", criteria: evidence.map((said, i) => ({ id: `c${i}`, score: 10, passed: false, evidence: said })) });
const said = (...texts: ReadonlyArray<string>) => texts.map((text) => ({ verdict: "bad", at: "then", text }));
const lesson = { problem: "below the pass mark", score: null, answer: undefined, verdict: undefined, remarks: [] };

describe("what one run shows", () => {
  it("is what its agent answered, what was found in that and what was said of it", () => {
    expect(traceOf(run, { ...lesson, score: 40, answer: ended("Once upon a time"), verdict: judged("Slow"), remarks: said("Too long", " ") })).toEqual({
      runId: "r1", title: "A film", problem: "below the pass mark", score: 40, findings: ["c0 (10): Slow"], notes: ["Too long"], output: "Once upon a time",
    });
    expect(traceOf(run, { ...lesson, verdict: judged(...Array<string>(12).fill("Slow")) })?.findings).toHaveLength(10);
    expect(exampleOf(run, { answer: ended({ words: 3 }) }, "high measured reward")).toEqual({ runId: "r1", title: "A film", output: '{"words":3}', feedback: "high measured reward" });
    expect(exampleOf(run, { answer: ended("Hello") })).toEqual({ runId: "r1", title: "A film", output: "Hello" });
  });

  it("is nothing when there is nothing to read of it", () => {
    expect(traceOf(run, { ...lesson, score: 40, answer: ended(" "), remarks: said("") })).toBeUndefined();
    expect(exampleOf(run, { answer: undefined }, "high measured reward")).toBeUndefined();
  });

  it("is, of its last judge alone, what the work failed or else what the judge noted", () => {
    const { db } = openTestDb(workflowJournal);
    const judge = (activity_name: string, seq: number, { outcome }: ReturnType<typeof ended>, status = "completed") =>
      db.insert(workflowJournal).values(createWorkflowJournalFactory({ run_id: "r1", activity_name, kind: "eval", status, score: 60, started_seq: seq, finished_seq: seq + 1, result_json: JSON.stringify(outcome) })).run();
    expect(lastFindings(db, "r1")).toBeUndefined();
    judge("first", 1, judged("Slow"));
    judge("second", 3, judged("No captions", "x".repeat(900)));
    judge("third", 5, judged("It was sent back"), "invalidated");
    expect(lastFindings(db, "r1")).toMatch(/^c0 \(10\): No captions\nc1 \(10\): x+ \[\.\.\.\]$/);
    expect(lastFindings(db, "r1")?.length).toBeLessThan(420);
    judge("fourth", 7, ended({ note: "Clear and steady" }));
    expect(lastFindings(db, "r1")).toBe("Clear and steady");
  });

  // @spec INV-GEPA-008
  it.each([
    ["plain text", "x"],
    ["text that is escaped", "<"],
    ["characters of two halves", "a\u{1F600}\u{1F600}"],
  ])("is no more than it may be when all of it is long, in %s", (_name, unit) => {
    const long = unit.repeat(5_000);
    const longRun = { id: "r".repeat(97), title: long };
    const trace = traceOf(longRun, { problem: long, score: 12.5, answer: ended(long), verdict: judged(...Array<string>(12).fill(long)), remarks: said(...Array<string>(7).fill(long)) });
    expect(promptChars(trace ?? null)).toBeLessThanOrEqual(5_000);
    // What is said last goes first: each kind of text still has its part.
    expect(trace?.findings[0]).toMatch(/^c0 \(10\): /);
    expect([trace?.notes.length, trace?.output?.endsWith(" [...]"), trace?.problem.endsWith(" [...]")]).toEqual([5, true, true]);

    // With little else to read, more of the answer stays.
    const alone = traceOf(run, { ...lesson, answer: ended(long) });
    expect((alone?.output?.length ?? 0) / (trace?.output?.length ?? 0)).toBeGreaterThan(4);
    const example = exampleOf(longRun, { answer: ended(long) }, long);
    expect(promptChars(example ?? null)).toBeLessThanOrEqual(3_500);
    expect(example?.output).toBe(alone?.output);
  });
});
