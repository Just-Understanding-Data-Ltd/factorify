import { testWorkflow } from "@tx-agent-kit/sdk/testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { article } from "./index";

const run = Effect.runPromise;
const verdict = (score: number, ...problems: ReadonlyArray<string>) => JSON.stringify({ score, blockers: 0, problems });

/** An agent that numbers its drafts, and a judge that gives these verdicts in turn. */
const start = (...verdicts: ReadonlyArray<string>) => {
  const prompts: Array<{ readonly step: string; readonly prompt: string }> = [];
  let judged = 0;
  const written: Array<string | undefined> = [];
  return Effect.map(
    testWorkflow(article, {
      input: {},
      title: "Why rivers bend",
      arm: { tone: "dry" },
      passMark: 85,
      agent: ({ prompt }, step) => {
        prompts.push({ step, prompt });
        return step.startsWith("eval") ? (verdicts[judged++] ?? "") : `The ${step} text`;
      },
      command: ({ stdin }) => {
        written.push(stdin);
        return "";
      },
    }),
    (test) => ({ test, written, prompts, promptOf: (step: string) => prompts.filter((asked) => asked.step === step).at(-1)?.prompt }),
  );
};

describe("the example article workflow", () => {
  it("publishes the draft that a person approved", () =>
    run(
      Effect.gen(function* () {
        const { test, written, promptOf } = yield* start(verdict(90));
        expect(test.state()).toEqual({ status: "waiting", waitingFor: ["human-review"] });
        expect(promptOf("draft-1")).toContain('Write a dry 300-word article titled "Why rivers bend"');
        expect(yield* test.approve("human-review")).toMatchObject({ status: "finished", value: { uri: "memory://article.md" } });
        expect(written).toEqual(["The draft-1 text\n"]);
      }),
    ));

  it("has the work redone with the judge's notes, at most twice", () =>
    run(
      Effect.gen(function* () {
        const { test, promptOf } = yield* start(verdict(40, "too long"), verdict(60, "no dates"), verdict(70, "still no dates"));
        expect(promptOf("draft-2")).toContain("Your previous version:\nThe draft-1 text\n\nA reviewer sent it back:\ntoo long");
        // No review and no file: the control plane fails a run whose last verdict turns the work down.
        expect(test.state()).toEqual({ status: "finished", value: "The draft-3 text" });
        expect(test.entries().map(({ name }) => name)).toEqual(["research", "draft-1", "eval-1", "draft-2", "eval-2", "draft-3", "eval-3"]);
      }),
    ));

  it("goes back to the draft with a person's note, and keeps the research", () =>
    run(
      Effect.gen(function* () {
        const { test, prompts, promptOf } = yield* start(verdict(90), verdict(95));
        expect(yield* test.sendBack("draft-1", "Start with the river")).toEqual({ status: "waiting", waitingFor: ["human-review"] });
        expect(promptOf("draft-1")).toContain("Start with the river");
        expect(prompts.map(({ step }) => step)).toEqual(["research", "draft-1", "eval-1", "draft-1", "eval-1"]);
      }),
    ));
});
