/** A control plane with a factory of a typed workflow, and workers that call it, for tests. */
import { Effect, Schema } from "effect";
import { defaultFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { run, tempDir } from "@factorify/testing/testing";
import type { EntryError, EntryOutcome, FinishStepInput, LeaveRunInput, StartStepInput, StopStepInput, Wait } from "@factorify/sdk/protocol";
import { afterEach, beforeEach, vi } from "vitest";
import type { ConfigStore } from "../../platform/config-store";
import type { SqliteDb } from "../../platform/db/sqlite";
import { registerVerticalPlugin } from "../plugins";
import type { VerticalFactorySpec } from "@factorify/sdk/factory-settings";
import { type ControlPlaneDeps, refuse } from "../../platform/use-case";
import { resolveApproval } from "../../features/approvals/use-cases";
import { resumeRun } from "../../features/runs/use-cases";
import { addQueue, failureCode, fixedConfigStore, openUseCaseTestDeps } from "../../platform/testing";
import { claimRun, registerWorker } from "../../features/workers/use-cases";
import { sendRunSignal } from "../../features/workflow-signals/use-cases";

export const T0 = Date.parse("2026-06-01T12:00:00.000Z");
export const ARTICLE = { name: "article", version: 1 } as const;

export const factory = (id: string, over: Partial<VerticalFactorySpec> = {}): VerticalFactorySpec => ({
  id,
  name: id,
  version: "1.0.0",
  outputType: "text/markdown",
  workflow: ARTICLE,
  defaultRubricId: "rb",
  approvalMode: "needs_human_approve",
  ...over,
});

/** A factory from before workflows, as its row was left when the stages were removed: nothing can carry out its runs. */
export const addStagesFactory = (db: SqliteDb, id: string): void => {
  db.raw
    .prepare(`INSERT INTO factories (id, name, version, output_type, default_rubric_id, updated_at) VALUES (?, ?, '1', 'text/markdown', 'rb', 'then')`)
    .run(id, id);
};

/** Register factories that carry out `article@1`, for tests that only need their runs. */
export const addFactories = (db: SqliteDb, ...ids: ReadonlyArray<string>) =>
  registerVerticalPlugin(db, { id: "test", name: "Test", version: "1", rubrics: [], arms: [], factories: ids.map((id) => factory(id)) });

/** Every control-plane service, and the factory `example-editorial` that carries out `article@1`. */
export const openFactoryTestDeps = (configStore?: ConfigStore) =>
  openUseCaseTestDeps(configStore).pipe(Effect.tap(({ db }) => addFactories(db, "example-editorial")));

export const pushRun = (deps: ControlPlaneDeps, runId: string, factoryId = "example-editorial") =>
  deps.queueAndon.pushBatch("default", { factoryId, items: [{ runId, title: runId, payloadJson: "{}" }] });

/** `openFactoryTestDeps` with one run of the factory on the default queue. */
export const openQueuedRunTestDeps = (runId: string, configStore?: ConfigStore) =>
  openFactoryTestDeps(configStore).pipe(Effect.tap(({ deps }) => pushRun(deps, runId)));

/** Register a worker that can carry out `article@1`. */
export const registerArticleWorker = (deps: ControlPlaneDeps, workerId = "w1") =>
  registerWorker.run(deps, { workerId, hostSlug: "studio", name: workerId, capabilities: [], workflows: ["article@1"] });

/** Worker w1 registers and claims the next run, so it holds the run's lease. */
export const claimForW1 = (deps: ControlPlaneDeps) =>
  registerArticleWorker(deps).pipe(Effect.andThen(claimRun.run(deps, { workerId: "w1" })), Effect.map(({ job }) => job));

const RunState = Schema.Struct({
  status: Schema.String,
  current_stage: Schema.String,
  attempts: Schema.Number,
  not_before: Schema.NullOr(Schema.String),
  last_error: Schema.NullOr(Schema.String),
  cost_millicents: Schema.Number,
  rubric_score: Schema.NullOr(Schema.Number),
  blocker_count: Schema.Number,
  human_verdict: Schema.NullOr(Schema.String),
  final_artifact_uri: Schema.NullOr(Schema.String),
  leased_by_worker: Schema.NullOr(Schema.String),
  required_capabilities: Schema.NullOr(Schema.String),
  manifest_json: Schema.String,
});

export const ok = (value: Schema.Json = null): EntryOutcome => ({ ok: true, value });
export const failed = (signature: string, message = signature): EntryOutcome => ({ ok: false, error: { signature, message } });

/** What a run can wait for. */
export const review = (name: string, more: { readonly rewindTo?: string; readonly show?: string } = {}) => ({ kind: "review", name, ...more }) as const;
export const timer = (name: string, durationMs: number) => ({ kind: "timer", name, durationMs }) as const;
export const signal = (name: string) => ({ kind: "signal", name }) as const;

const missing = (message: string) => refuse("not_found", message);

export const openWorkflowTest = Effect.fnUntraced(function* (config: FactorifyConfig = defaultFactorifyConfig, dbPath?: string) {
  const artifactsRoot = tempDir();
  const { db, deps } = yield* openUseCaseTestDeps(fixedConfigStore(config), { artifactsRoot, ...(dbPath === undefined ? {} : { dbPath }) });
  yield* addQueue(deps, "default", 8);
  yield* registerVerticalPlugin(db, {
    id: "test",
    name: "Test",
    version: "1",
    rubrics: [{ id: "rb", name: "Rubric", version: "1", passThreshold: 80, criteriaJson: '["clear"]' }],
    factories: [
      factory("fac"),
      factory("auto", { approvalMode: "auto_approve", autoApproveMinScore: 90 }),
    ],
    arms: [{ id: "arm-1", factoryId: "fac", slug: "one", status: "active", configJson: '{"tone":"dry"}' }],
  });

  const register = (
    workerId: string,
    options: { readonly capabilities?: ReadonlyArray<string>; readonly workflows?: ReadonlyArray<string> } = {},
  ) =>
    registerWorker.run(deps, {
      workerId,
      hostSlug: "host",
      name: workerId,
      capabilities: options.capabilities ?? [],
      workflows: options.workflows ?? ["article@1"],
      maxConcurrency: 8,
    });
  yield* register("w1");

  const push = (runId: string, factoryId = "fac", payload: Schema.JsonObject = {}, armId = "auto") =>
    deps.queueAndon.pushBatch("default", { factoryId, armId, items: [{ runId, title: runId, payloadJson: JSON.stringify(payload) }] });

  const claim = (workerId = "w1", available?: ReadonlyArray<string>) =>
    claimRun.run(deps, { workerId, ...(available ? { available } : {}) }).pipe(Effect.map(({ job }) => job));

  /** One attempt of a run, as the worker that holds it sees it. */
  const attemptOf = (runId: string, attempt: number, workerId = "w1") => {
    const lease = { runId, attempt };
    const wf = deps.runWorkflow;
    const startStep = (name: string, kind: "step" | "eval" = "step", more: Partial<StartStepInput> = {}) => wf.startStep(workerId, { ...lease, name, kind, ...more });
    const finishStep = (name: string, outcome: EntryOutcome, more: Partial<FinishStepInput> = {}) =>
      wf.finishStep(workerId, { ...lease, name, kind: "step", outcome, durationMs: 5, ...more });
    const stopStep = (name: string, costMillicents: number, more: Partial<StopStepInput> = {}) => wf.stopStep(workerId, { ...lease, name, costMillicents, ...more });
    const leave = (because: LeaveRunInput["because"]) => wf.leave(workerId, { ...lease, because }).pipe(Effect.map(({ status }) => status));
    return {
      ...lease,
      open: () => wf.open(workerId, lease),
      startStep,
      finishStep,
      stopStep,
      /** Start a step and finish it with `value`. */
      step: (name: string, value: Schema.Json = name) => startStep(name).pipe(Effect.andThen(finishStep(name, ok(value)))),
      judge: (name: string, score: number, blockers = 0) =>
        startStep(name, "eval").pipe(Effect.andThen(finishStep(name, ok({ score }), { kind: "eval", score, blockers }))),
      ask: (wait: Wait) => wf.askWait(workerId, { ...lease, wait }),
      leave,
      waitFor: (...names: ReadonlyArray<string>) => leave({ reason: "waiting", names }),
      retry: (step: string, error: EntryError) => leave({ reason: "retry", step, error }),
      elsewhere: (step: string, needs: ReadonlyArray<string>) => leave({ reason: "elsewhere", step, needs }),
      finish: (outcome: EntryOutcome = ok("done")) => wf.finish(workerId, { ...lease, outcome }).pipe(Effect.map(({ status }) => status)),
    };
  };

  /** Claim the next run, which must be `runId`. */
  const take = (runId: string, workerId = "w1") =>
    claim(workerId).pipe(
      Effect.flatMap((job) =>
        job?.id === runId
          ? Effect.succeed(attemptOf(runId, job.attempts, workerId))
          : Effect.fail(missing(`expected to claim ${runId}, not ${job?.id ?? "nothing"}`)),
      ),
    );

  /** Push a run, claim it and finish a first step. */
  const begin = Effect.fnUntraced(function* (runId: string, factoryId?: string) {
    yield* push(runId, factoryId);
    const attempt = yield* take(runId);
    yield* attempt.step("write", "draft one");
    return attempt;
  });

  const resume = (runId: string, fromStage?: string) => resumeRun.run(deps, { runId, ...(fromStage ? { fromStage } : {}) });
  const send = (runId: string, signalName: string, payload: Schema.Json) =>
    sendRunSignal.run(deps, { runId, signalName, payloadJson: JSON.stringify(payload) });

  const runRow = (runId: string) =>
    Schema.decodeUnknownSync(RunState)(db.raw.prepare(`SELECT * FROM factory_runs WHERE id = ?`).get(runId));
  const entries = (runId: string) => deps.workflow.listEntriesForRun(runId);
  /** `name:status` of each entry of a run, in the order they started. */
  const journal = (runId: string) => entries(runId).pipe(Effect.map((all) => all.map((entry) => `${entry.name}:${entry.status}`)));
  const eventsOf = (runId: string, eventType: string) =>
    db.raw
      .prepare(`SELECT stage_id, payload_json FROM factory_events WHERE run_id = ? AND event_type = ? ORDER BY rowid`)
      .all(runId, eventType)
      .map((event) => ({
        stageId: event["stage_id"],
        ...Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(event["payload_json"]),
      }));
  /** Finish this many more steps of a run at once, each with this value. */
  const fill = (runId: string, count: number, value: Schema.Json = null): void => {
    db.raw
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?),
              last(seq) AS (SELECT MAX(MAX(COALESCE(started_seq, 0)), MAX(COALESCE(finished_seq, 0))) FROM workflow_journal WHERE run_id = ?)
         INSERT INTO workflow_journal (id, run_id, activity_name, idempotency_key, status, result_json, kind, started_seq, finished_seq, attempt, created_at, updated_at, finished_at)
         SELECT 'fill-' || ? || i, ?, 'fill-' || i, 'step:' || ? || ':fill-' || i, 'completed', ?, 'step', seq + 2 * i - 1, seq + 2 * i, 1, ?, ?, ? FROM n, last`,
      )
      .run(count, runId, runId, runId, runId, JSON.stringify(ok(value)), ...Array.from({ length: 3 }, () => new Date().toISOString()));
  };
  const spendOf = (runId: string) =>
    Number(db.raw.prepare(`SELECT COALESCE(SUM(millicents), 0) AS total FROM spend_entries WHERE run_id = ?`).get(runId)?.["total"]);
  /** The id of the pending gate of a review. */
  const gate = (runId: string, name: string) =>
    deps.workflow.listPendingApprovals().pipe(
      Effect.flatMap((gates) => {
        const found = gates.find((g) => g.run_id === runId && g.gate_id === name);
        return found ? Effect.succeed(found.id) : Effect.fail(missing(`no pending review ${name}`));
      }),
    );
  /** Decide the pending review `name`, as alice. */
  const decide = (
    runId: string,
    name: string,
    decision: "approved" | "rejected" | "rewind",
    more: { readonly note?: string; readonly rewindToStage?: string } = {},
  ) => gate(runId, name).pipe(Effect.flatMap((approvalId) => resolveApproval.run(deps, { approvalId, decision, reviewer: "alice", ...more })));
  /** What the arm of the factory "fac" has earned. */
  const arm = () => ({ ...db.raw.prepare(`SELECT trials, successes, reward_sum FROM bandit_arms WHERE id = 'arm-1'`).get() });
  return { db, deps, code: failureCode, register, push, claim, take, begin, attemptOf, resume, send, decide, runRow, entries, journal, eventsOf, fill, spendOf, gate, arm };
});

export type WorkflowTest = Effect.Success<ReturnType<typeof openWorkflowTest>>;

/** The control plane of the test under way, once `useWorkflowTest` is called at the top of its file. */
export let t: WorkflowTest;

/** Start over with a new `t`, and these settings. */
export const reopen = Effect.fnUntraced(function* (config?: FactorifyConfig) {
  t = yield* openWorkflowTest(config);
});

/** Give every test of the calling file a new `t`, with the clock at T0. The config is asked for anew each time. */
export const useWorkflowTest = (config?: () => FactorifyConfig): void => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    return run(reopen(config?.()));
  });
  afterEach(() => void vi.useRealTimers());
};

/** Settings under which repeated failures do not slow the queue. */
export const NEVER_SLOWS = { ...defaultFactorifyConfig, alerts: { ...defaultFactorifyConfig.alerts, andonConsecutiveFailures: 50 } };

export const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
