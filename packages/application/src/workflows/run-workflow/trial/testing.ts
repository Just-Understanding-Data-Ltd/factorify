/** The control plane's journal as a trial of the SDK's journal rules and histories: one run that worker w1 carries out. */
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import { JournalError, type RunJournal } from "@factorify/sdk";
import { type ApprovalRule, type JournalTrial, TRIAL } from "@factorify/sdk/journal-rules/testing";
import { workflowKey } from "@factorify/sdk/protocol";
import type { MemoryRunStatus } from "@factorify/sdk/testing";
import { sweepControlPlane } from "../../maintenance";
import { registerVerticalPlugin } from "../../plugins";
import type { ControlPlaneError } from "../../../platform/schemas";
import { resolveApproval } from "../../../features/approvals/use-cases";
import { cancelRun } from "../../../features/runs/run-control";
import { deregisterWorker } from "../../../features/workers/use-cases";
import { factory, later, NEVER_SLOWS, ok, reopen, t } from "../testing";

const UnusedSignals = Schema.Struct({ signals: Schema.fromJsonString(Schema.Array(Schema.String)) });
const decodeUnused = Schema.decodeUnknownSync(Schema.Array(UnusedSignals));

export const trialConfig = mergeFactorifyConfig({
  ...NEVER_SLOWS,
  retry: { ...defaultFactorifyConfig.retry, maxAttempts: TRIAL.maxAttempts, initialIntervalSec: 0 },
});

/** As a worker hears it over HTTP: a conflict says that the lease has moved on, and anything else is final. */
const heard = <A>(call: Effect.Effect<A, ControlPlaneError>): Effect.Effect<A, JournalError> =>
  Effect.suspend(() => {
    // Nothing happens at the same moment as what came before it.
    later(1);
    return Effect.mapError(call, ({ code, message }) => new JournalError({ reason: code === "conflict" ? "lease_lost" : "refused", message }));
  });

export const journalOf = (runId: string, attempt: number, workerId = "w1"): RunJournal => {
  const lease = { runId, attempt };
  const { open, startStep, finishStep, stopStep, askWait, leave, finish } = t.deps.runWorkflow;
  return {
    ...lease,
    open: heard(open(workerId, lease)),
    startStep: (step) => heard(startStep(workerId, { ...lease, ...step })),
    finishStep: (step) => heard(finishStep(workerId, { ...lease, ...step })),
    stopStep: (step) => heard(stopStep(workerId, { ...lease, ...step })),
    askWait: (wait, insteadOf) => heard(askWait(workerId, { ...lease, wait, insteadOf })),
    leave: (because) => heard(leave(workerId, { ...lease, because })),
    finish: (result) => heard(finish(workerId, { ...lease, ...result })),
  };
};

/** False when the control plane refused it as a bad request. */
const accepted = <A>(event: Effect.Effect<A, ControlPlaneError>): Effect.Effect<boolean> =>
  event.pipe(
    Effect.as(true),
    Effect.catch((error) => (error.code === "bad_request" ? Effect.succeed(false) : Effect.die(error))),
  );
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
export const statusOf = (runId: string): Effect.Effect<MemoryRunStatus> =>
  Effect.suspend(() => {
    const { status } = t.runRow(runId);
    const known = STATUS.get(status);
    return known === undefined ? Effect.die(`the run is ${status}`) : Effect.succeed(known);
  });

const decodeDiverged = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ attempt: Schema.Number, stageId: Schema.String, insteadOf: Schema.String })));

export const openTrial = (rule?: ApprovalRule): Effect.Effect<JournalTrial> =>
  Effect.gen(function* () {
    yield* reopen(trialConfig);
    yield* registerVerticalPlugin(t.db, {
      id: "trial",
      name: "Trial",
      version: "1",
      rubrics: [{ id: "trial", name: "Rubric", version: "1", passThreshold: TRIAL.passMark, criteriaJson: "[]" }],
      arms: [],
      factories: [factory("trial", { workflow: TRIAL.workflow, defaultRubricId: "trial", ...rule })],
    });
    yield* t.push("r1", "trial");
    const passTime = (ms: number) =>
      Effect.suspend(() => {
        later(ms);
        return happens(sweepControlPlane(t.deps, new Date()));
      });
    const claim = Effect.gen(function* () {
      // Long enough for the lease of a worker that died.
      yield* passTime((yield* statusOf("r1")) === "running" ? 3_600_000 : 1);
      yield* t.register("w1", { workflows: [workflowKey(TRIAL.workflow)] });
      const job = yield* t.claim();
      return journalOf("r1", job?.attempts ?? 0);
    });
    const approve = (review: string) =>
      Effect.flatMap(t.gate("r1", review), (approvalId) => resolveApproval.run(t.deps, { approvalId, decision: "approved", reviewer: "ann" }));
    const finishChild = Effect.fnUntraced(function* (name: string, value: string) {
      const child = (yield* t.entries("r1")).find((entry) => entry.name === name && entry.finishedSeq === null && entry.status !== "forgotten")?.childRunId;
      // Its siblings stay queued.
      t.db.raw.prepare(`UPDATE factory_runs SET priority = 'high' WHERE id = ?`).run(child ?? null);
      yield* t.register("w2");
      const job = yield* t.claim("w2");
      if (!job || job.id !== child) return yield* Effect.die(`"${name}" waits for ${child ?? "nothing"}, not for ${job?.id ?? "nothing"}`);
      yield* journalOf(job.id, job.attempts, "w2").finish({ outcome: ok(value) });
    });
    return {
      claim: Effect.orDie(claim),
      handBack: happens(deregisterWorker.run(t.deps, { workerId: "w1" })),
      status: statusOf("r1"),
      passTime,
      signal: (name, value) => accepted(t.send("r1", name, value)),
      finishChild: (name, value) => happens(finishChild(name, value)),
      approve: (review) => happens(approve(review)),
      sendBack: (review, to, note) => accepted(t.decide("r1", review, "rewind", { rewindToStage: to, note })),
      rerun: happens(t.resume("r1")),
      fill: (_, count, value) => Effect.sync(() => t.fill("r1", count, value)),
      diverged: Effect.sync(() =>
        decodeDiverged(t.eventsOf("r1", "replay_diverged")).map(({ attempt, stageId: name, insteadOf }) => ({ attempt, name, insteadOf })),
      ),
      requestCancel: happens(cancelRun.run(t.deps, { runId: "r1", actor: "ann", reason: "stop" })),
      unusedSignals: Effect.sync(() => {
        const events = decodeUnused(t.eventsOf("r1", "signals_unused"));
        expect(events.length).toBeLessThan(2);
        return events.flatMap(({ signals }) => signals);
      }),
    } satisfies JournalTrial;
  }).pipe(Effect.orDie);
