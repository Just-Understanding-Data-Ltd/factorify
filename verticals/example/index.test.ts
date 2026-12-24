import { neverUsed, testFactory, testWorkflow } from "@factorify/sdk/testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { editorial } from "./index";
import { articleV1, articleV2 } from "./short-forms";

const run = Effect.runPromise;
/** What the critic says of each criterion: this score, and a problem when there is one. */
const verdict = (score: number, problem = "") => ({
  criteria: editorial.rubric.criteria.map(({ id }) => ({ id, score, passed: problem === "" || id !== "reader_clarity", evidence: problem })),
});

/** A writer that numbers its drafts, and a critic that gives these verdicts in turn. */
const start = (...verdicts: ReadonlyArray<ReturnType<typeof verdict>>) => {
  let judged = 0;
  const written: Array<string | undefined> = [];
  return Effect.map(
    testFactory(editorial, {
      arm: "dry",
      input: { audience: "anglers" },
      title: "Why rivers bend",
      agent: {
        researcher: { facts: ["Water is lazy", "Banks wear away"] },
        writer: (_ask, step) => `The ${step} text`,
        critic: () => verdicts[judged++] ?? "",
      },
      command: ({ stdin }) => {
        written.push(stdin);
        return "";
      },
    }),
    (test) => ({ test, written, lastAsked: (step: string) => test.asked().filter((ask) => ask.step === step).at(-1) }),
  );
};

describe("the example factory", () => {
  it("publishes the draft that a person approved", () =>
    run(
      Effect.gen(function* () {
        const { test, written, lastAsked } = yield* start(verdict(90));
        expect(test.state()).toEqual({ status: "waiting", waitingFor: ["human-review"] });
        expect(lastAsked("draft-1")?.prompt).toContain('Write a dry 300-word article for anglers titled "Why rivers bend" from these facts only:\n\nWater is lazy\nBanks wear away');
        expect(yield* test.approve("human-review")).toMatchObject({ status: "finished", value: { uri: "memory://article.md" } });
        expect(written).toEqual(["The draft-1 text\n"]);
      }),
    ));

  it("has the writer redo the work with the judge's notes, at most twice", () =>
    run(
      Effect.gen(function* () {
        const { test, lastAsked } = yield* start(verdict(40, "too long"), verdict(60, "no dates"), verdict(70, "still no dates"));
        expect(lastAsked("draft-2")?.prompt).toContain("changed:\nClear reader-first explanation: too long");
        expect(lastAsked("draft-3")?.prompt).toContain("changed:\nClear reader-first explanation: no dates");
        // One conversation: each draft carries on from the one before.
        expect([lastAsked("draft-2"), lastAsked("draft-3")]).toMatchObject([{ agent: "writer", thread: { turn: 1 } }, { agent: "writer", thread: { turn: 2 } }]);
        // No review and no file: a run whose last verdict turns the work down has failed.
        expect(test.state()).toMatchObject({ status: "failed", error: { signature: "below_pass_mark" } });
        expect(test.entries().map(({ name }) => name)).toEqual(["research", "draft-1", "eval-1", "draft-2", "eval-2", "draft-3", "eval-3"]);
      }),
    ));

  it("finishes runs of its earlier versions: in a direct tone unless the arm has another, and in version 1 with one score", () =>
    run(
      Effect.gen(function* () {
        const agent = { researcher: { facts: [] }, writer: "The text" };
        const first = yield* testWorkflow(articleV1, { input: {}, passMark: 85, rubric: "the criteria", agent: { ...agent, critic: { score: 90 } } });
        expect(first.state()).toEqual({ status: "waiting", waitingFor: ["human-review"] });
        expect(first.asked().at(-1)?.prompt).toContain("against these criteria: the criteria");
        const second = yield* testWorkflow(articleV2, { input: {}, passMark: 85, rubric: JSON.stringify(editorial.rubric.criteria), agent: { ...agent, critic: verdict(90) } });
        expect(second.state()).toEqual({ status: "waiting", waitingFor: ["human-review"] });
        for (const test of [first, second]) expect(test.asked()[1]?.prompt).toContain("Write a direct 300-word article titled");
      }),
    ));

  it("goes back to the draft with a person's note, and keeps the research", () =>
    run(
      Effect.gen(function* () {
        const { test, lastAsked } = yield* start(verdict(90), verdict(95));
        expect(yield* test.sendBack("draft-1", "Start with the river")).toEqual({ status: "waiting", waitingFor: ["human-review"] });
        expect(lastAsked("draft-1")?.prompt).toContain("Start with the river");
        expect(test.asked().map(({ step }) => step)).toEqual(["research", "draft-1", "eval-1", "draft-1", "eval-1"]);
      }),
    ));

  // The last one, because it goes by the runs of those before it.
  it("reads every setting of its arms, and judges by every criterion", () => expect(neverUsed(editorial)).toEqual([]));
});
