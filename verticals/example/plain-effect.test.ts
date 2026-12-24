import { definePlugin } from "@factorify/sdk";
import { neverUsed, replayRun, testFactory } from "@factorify/sdk/testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { editorial } from "./index";
import { plainEditorial } from "./plain-effect";

const run = Effect.runPromise;
/** What the critic says of each criterion: this score, and a problem when there is one. */
const verdict = (score: number, problem = "") => ({
  criteria: editorial.rubric.criteria.map(({ id }) => ({ id, score, passed: problem === "" || id !== "reader_clarity", evidence: problem })),
});

/** The same run of either form: a critic that gives these verdicts in turn, and a person who sends it back once and then approves. */
const story = (factory: typeof editorial | typeof plainEditorial, ...verdicts: ReadonlyArray<ReturnType<typeof verdict>>) =>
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

describe("the example written with Effect's own workflow, activities and deferred", () => {
  it("does what the other form does: the same questions, the same waits, the same journal", () =>
    run(
      Effect.gen(function* () {
        for (const verdicts of [[verdict(90), verdict(95)], [verdict(40, "too long"), verdict(60, "no dates"), verdict(70, "still no dates")]]) {
          const plain = yield* story(plainEditorial, ...verdicts);
          const ours = yield* story(editorial, ...verdicts);
          expect(plain).toEqual(ours);
        }
      }),
    ));

  it("publishes the draft that a person approved", () =>
    run(
      Effect.gen(function* () {
        const { first, last, printed } = yield* story(plainEditorial, verdict(90), verdict(95));
        expect(first).toEqual({ status: "waiting", waitingFor: ["human-review"] });
        expect(last).toMatchObject({ status: "finished", value: { uri: "memory://article.md" } });
        expect(printed).toEqual(["The draft-1 text\n"]);
      }),
    ));

  it("goes on with a run that the other form began, at every point of it", () =>
    run(
      Effect.gen(function* () {
        const { entries } = yield* story(editorial, verdict(90), verdict(95));
        const input = { audience: "anglers" };
        const rubric = JSON.stringify(editorial.rubric.criteria);
        const finished = [...entries].sort((a, b) => (a.finishedSeq ?? 0) - (b.finishedSeq ?? 0));
        const next = yield* Effect.forEach([...finished, undefined], (_entry, done) => replayRun(plainEditorial.workflow, { input, rubric, arm: { tone: "dry" }, entries: finished.slice(0, done) }));
        expect(next).toEqual([...["research", "draft-1", "eval-1", "human-review", "publish"].map((name) => ({ fits: true, next: name })), { fits: true }]);
      }),
    ));

  it("tells the control plane the same of itself", () => {
    const [plain, ours] = [plainEditorial, editorial].map((factory) => {
      const { workflow, previousWorkflows: _previous, ...told } = definePlugin({ id: "example", factories: [factory] }).factories[0] ?? {};
      return { ...told, workflow: { name: workflow?.name, version: workflow?.version } };
    });
    expect(plain).toEqual(ours);
  });

  it("reads every setting of its arms, and judges by every criterion", () => expect(neverUsed(plainEditorial)).toEqual([]));
});
