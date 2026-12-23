import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import { JournalError, type RunJournal } from "@factorify/sdk";
import { type ApprovalRule, type JournalTrial, journalRules, TRIAL } from "@factorify/sdk/journal-rules/testing";
import { workflowKey } from "@factorify/sdk/protocol";
import type { MemoryRunStatus } from "@factorify/sdk/testing";
import { sweepControlPlane } from "../maintenance";
import { registerVerticalPlugin } from "../plugins";
import type { ControlPlaneError } from "../schemas";
import { resolveApproval } from "../use-cases/approvals";
import { cancelRun } from "../use-cases/run-control";
import { factory, later, NEVER_SLOWS, reopen, t, useWorkflowTest } from "./testing";

const config = mergeFactorifyConfig({ ...NEVER_SLOWS, retry: { ...defaultFactorifyConfig.retry, maxAttempts: TRIAL.maxAttempts, initialIntervalSec: 0 } });
useWorkflowTest(() => config);

/** As a worker hears it over HTTP: a conflict says that the lease has moved on, and anything else is final. */
const heard = <A>(call: Effect.Effect<A, ControlPlaneError>): Effect.Effect<A, JournalError> =>
  Effect.suspend(() => {
    // Nothing happens at the same moment as what came before it.
    later(1);
    return Effect.mapError(call, ({ code, message }) => new JournalError({ reason: code === "conflict" ? "lease_lost" : "refused", message }));
  });

const journalOf = (runId: string, attempt: number): RunJournal => {
  const lease = { runId, attempt };
  const { open, startStep, finishStep, stopStep, askWait, leave, finish } = t.deps.runWorkflow;
  return {
    ...lease,
    open: heard(open("w1", lease)),
    startStep: (step) => heard(startStep("w1", { ...lease, ...step })),
    finishStep: (step) => heard(finishStep("w1", { ...lease, ...step })),
    stopStep: (step) => heard(stopStep("w1", { ...lease, ...step })),
    askWait: (wait) => heard(askWait("w1", { ...lease, wait })),
    leave: (because) => heard(leave("w1", { ...lease, because })),
    finish: (result) => heard(finish("w1", { ...lease, ...result })),
  };
};

const happens = <A, E>(event: Effect.Effect<A, E>): Effect.Effect<void> => Effect.asVoid(Effect.orDie(event));

const STATUS: ReadonlyMap<string, MemoryRunStatus> = new Map([
  ["queued", "queued"],
  ["running", "running"],
  ["sleeping", "waiting"],
  ["waiting-human-review", "waiting"],
  ["passed", "completed"],
  ["failed", "failed"],
  ["cancelled", "cancelled"],
]);

const openTrial = (rule?: ApprovalRule): Effect.Effect<JournalTrial> =>
  Effect.gen(function* () {
    yield* reopen(config);
    yield* registerVerticalPlugin(t.db, {
      id: "trial",
      name: "Trial",
      version: "1",
      rubrics: [{ id: "trial", name: "Rubric", version: "1", passThreshold: TRIAL.passMark, criteriaJson: "[]" }],
      arms: [],
      factories: [factory("trial", { workflow: TRIAL.workflow, defaultRubricId: "trial", ...rule })],
    });
    yield* t.push("r1", "trial");
    const statusNow = () => t.runRow("r1").status;
    const passTime = (ms: number) =>
      Effect.suspend(() => {
        later(ms);
        return happens(sweepControlPlane(t.deps, new Date()));
      });
    const claim = Effect.gen(function* () {
      // Long enough for the lease of a worker that died.
      yield* passTime(statusNow() === "running" ? 3_600_000 : 1);
      yield* t.register("w1", { workflows: [workflowKey(TRIAL.workflow)] });
      const job = yield* t.claim();
      return journalOf("r1", job?.attempts ?? expect.unreachable(`the run is ${statusNow()}`));
    });
    const approve = (review: string) =>
      Effect.flatMap(t.gate("r1", review), (approvalId) => resolveApproval.run(t.deps, { approvalId, decision: "approved", reviewer: "ann" }));
    return {
      claim: Effect.orDie(claim),
      status: Effect.sync(() => STATUS.get(statusNow()) ?? expect.unreachable(`the run is ${statusNow()}`)),
      passTime,
      signal: (name, value) => happens(t.send("r1", name, value)),
      approve: (review) => happens(approve(review)),
      sendBack: (review, to, note) => happens(t.decide("r1", review, "rewind", { rewindToStage: to, note })),
      rerun: happens(t.resume("r1")),
      requestCancel: happens(cancelRun.run(t.deps, { runId: "r1", actor: "ann", reason: "stop" })),
    } satisfies JournalTrial;
  }).pipe(Effect.orDie);

describe("the control plane's journal", () => {
  // @spec INV-WF-071
  it.each(journalRules)("$rule", ({ check }) => Effect.runPromise(check(openTrial, (actual, expected, about) => expect(actual, about).toEqual(expected))), 60_000);
});
