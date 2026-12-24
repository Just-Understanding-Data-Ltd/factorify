import { defineFactory, definePlugin } from "@factorify/sdk";
import { replayRun, testFactory } from "@factorify/sdk/testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { editorial } from "./index";
import { article } from "./short-forms";

const run = Effect.runPromise;
/** The example's factory, with the workflow that is written in the short forms. */
const short = defineFactory({ id: editorial.id, workflow: article, rubric: editorial.rubric, arms: editorial.arms, improve: { agents: ["writer"], keep: ["Answer with the article alone, in Markdown"] } });
/** What the critic says of each criterion: this score, and a problem when there is one. */
const verdict = (score: number, problem = "") => ({
  criteria: editorial.rubric.criteria.map(({ id }) => ({ id, score, passed: problem === "" || id !== "reader_clarity", evidence: problem })),
});

/** The same run of either form: a critic that gives these verdicts in turn, and a person who sends it back once and then approves. */
const story = (factory: typeof editorial | typeof short, ...verdicts: ReadonlyArray<ReturnType<typeof verdict>>) =>
  Effect.gen(function* () {
    let judged = 0;
    const printed: Array<string | undefined> = [];
    const test = yield* testFactory(factory, {
      arm: "dry",
      input: { audience: "anglers" },
      title: "Why rivers bend",
      agent: {
        researcher: { facts: ["Water is lazy", "Banks wear away"] },
        writer: (_ask, step) => `The ${step} text`,
        critic: () => verdicts[judged++] ?? "",
      },
      command: ({ stdin }) => {
        printed.push(stdin);
        return "";
      },
    });
    const first = test.state();
    if (first.status === "waiting") {
      yield* test.sendBack("draft-1", "Start with the river");
      yield* test.approve("human-review");
    }
    return { first, last: test.state(), entries: test.entries(), asked: test.asked(), printed };
  });

describe("the short forms of the example", () => {
  it("do what Effect's own primitives do: the same questions, the same waits, the same journal", () =>
    run(
      Effect.gen(function* () {
        for (const verdicts of [[verdict(90), verdict(95)], [verdict(40, "too long"), verdict(60, "no dates"), verdict(70, "still no dates")]]) {
          expect(yield* story(short, ...verdicts)).toEqual(yield* story(editorial, ...verdicts));
        }
      }),
    ));

  it("began runs that go on with Effect's, at every point of them", () =>
    run(
      Effect.gen(function* () {
        const { entries } = yield* story(short, verdict(90), verdict(95));
        const input = { audience: "anglers" };
        const rubric = JSON.stringify(editorial.rubric.criteria);
        const finished = [...entries].sort((a, b) => (a.finishedSeq ?? 0) - (b.finishedSeq ?? 0));
        const next = yield* Effect.forEach([...finished, undefined], (_entry, done) => replayRun(editorial.workflow, { input, rubric, arm: { tone: "dry" }, entries: finished.slice(0, done) }));
        expect(next).toEqual([...["research", "draft-1", "eval-1", "human-review", "publish"].map((name) => ({ fits: true, next: name })), { fits: true }]);
      }),
    ));

  it("tell the control plane the same", () => {
    const [ours, plain] = [short, editorial].map((factory) => {
      const { workflow, previousWorkflows: _previous, ...told } = definePlugin({ id: "example", factories: [factory] }).factories[0] ?? {};
      return { ...told, workflow: { name: workflow?.name, version: workflow?.version } };
    });
    expect(ours).toEqual(plain);
  });
});
