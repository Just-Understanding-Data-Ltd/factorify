/** A control plane with a factory of a typed workflow, and workers that call it, for tests. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { defaultFactorifyConfig, mergeFactorifyConfig, type FactorifyConfig } from "@tx-agent-kit/config";
import { run } from "@tx-agent-kit/testing/testing";
import type { EntryError, EntryOutcome, FinishStepInput, LeaveRunInput, Wait } from "@tx-agent-kit/sdk/protocol";
import { afterEach, beforeEach, vi } from "vitest";
import type { ConfigStore } from "../config-store";
import type { SqliteDb } from "../db/sqlite";
import { registerVerticalPlugin } from "../plugins";
import { ControlPlaneError, type VerticalFactorySpec } from "../schemas";
import type { ControlPlaneDeps } from "../use-case";
import { resolveApproval } from "../use-cases/approvals";
import { resumeRun } from "../use-cases/runs";
import { failureCode, fixedConfigStore, openUseCaseTestDeps } from "../use-cases/testing";
import { claimRun, registerWorker } from "../use-cases/workers";
import { sendRunSignal } from "../use-cases/workflow-signals";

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

/** Put a run in `status`, held by worker w1 for attempt 1 when running. */
export const putIn = (db: SqliteDb, runId: string, status: string): void => {
  const running = status === "running";
  db.raw
    .prepare(`UPDATE factory_runs SET status = ?, leased_by_worker = ?, lease_expires_at = ?, attempts = 1 WHERE id = ?`)
    .run(status, running ? "w1" : null, running ? "2099-01-01T00:00:00.000Z" : null, runId);
};

const RunState = Schema.Struct({
  status: Schema.String,
  current_stage: Schema.String,
  attempts: Schema.Number,
  not_before: Schema.NullOr(Schema.String),
  last_error: Schema.NullOr(Schema.String),
  cost_millicents: Schema.Number,
  rubric_score: Schema.NullOr(Schema.Number),
  blocker_count: Schema.Number,
  final_artifact_uri: Schema.NullOr(Schema.String),
  leased_by_worker: Schema.NullOr(Schema.String),
  required_capabilities: Schema.NullOr(Schema.String),
  manifest_json: Schema.String,
});

export const ok = (value: Schema.Json = null): EntryOutcome => ({ ok: true, value });
export const failed = (signature: string, message = signature): EntryOutcome => ({ ok: false, error: { signature, message } });

const missing = (message: string) => new ControlPlaneError({ code: "not_found", message });

export const openWorkflowTest = Effect.fnUntraced(function* (config: FactorifyConfig = defaultFactorifyConfig, dbPath?: string) {
  const artifactsRoot = mkdtempSync(join(tmpdir(), "factorify-workflow-"));
  const { db, deps } = yield* openUseCaseTestDeps(fixedConfigStore(config), { artifactsRoot, ...(dbPath === undefined ? {} : { dbPath }) });
  yield* deps.execRepo.ensureQueue("default", 8);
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

  const push = (runId: string, factoryId = "fac", payload: Schema.JsonObject = {}) =>
    deps.queueAndon.pushBatch("default", { factoryId, items: [{ runId, title: runId, payloadJson: JSON.stringify(payload) }] });

  const claim = (workerId = "w1", available?: ReadonlyArray<string>) =>
    claimRun.run(deps, { workerId, ...(available ? { available } : {}) }).pipe(Effect.map(({ job }) => job));

  /** One attempt of a run, as the worker that holds it sees it. */
  const attemptOf = (runId: string, attempt: number, workerId = "w1") => {
    const lease = { runId, attempt };
    const wf = deps.runWorkflow;
    const startStep = (name: string, kind: "step" | "eval" = "step") => wf.startStep(workerId, { ...lease, name, kind });
    const finishStep = (name: string, outcome: EntryOutcome, more: Partial<FinishStepInput> = {}) =>
      wf.finishStep(workerId, { ...lease, name, kind: "step", outcome, durationMs: 5, ...more });
    const stopStep = (name: string, costMillicents: number) => wf.stopStep(workerId, { ...lease, name, costMillicents });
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
  const send = (runId: string, signalName: string, payload: string) =>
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
  const close = () => {
    db.raw.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  };
  return { db, deps, code: failureCode, register, push, claim, take, begin, attemptOf, resume, send, decide, runRow, entries, journal, eventsOf, spendOf, gate, arm, close };
});

export type WorkflowTest = Effect.Success<ReturnType<typeof openWorkflowTest>>;

/** The control plane of the test under way, once `useWorkflowTest` is called at the top of its file. */
export let t: WorkflowTest;

const open = Effect.fnUntraced(function* (config?: FactorifyConfig) {
  t = yield* openWorkflowTest(config);
});

/** Start over with other settings. */
export const reopen = (config: FactorifyConfig) =>
  Effect.suspend(() => {
    t.close();
    return open(config);
  });

/** Give every test of the calling file a new `t`, with the clock at T0. The config is asked for anew each time. */
export const useWorkflowTest = (config?: () => FactorifyConfig): void => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    return run(open(config?.()));
  });
  afterEach(() => {
    t.close();
    vi.useRealTimers();
  });
};

/** Settings under which repeated failures do not pause the queue. */
export const NEVER_PAUSES = mergeFactorifyConfig({ alerts: { ...defaultFactorifyConfig.alerts, andonConsecutiveFailures: 50 } });

export const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
