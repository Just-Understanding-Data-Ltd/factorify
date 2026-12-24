import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { defaultFactorifyConfig } from "@factorify/config";
import { attemptsUsed, holdsRunLease, requestRunCancel, retryDelaySec } from "@domains/factory-runs";
import { insertRuns } from "@domains/factory-runs/testing";
import { must } from "@factorify/testing/testing";
import { addQueue, openUseCaseTestDeps, type UseCaseTestDeps } from "../platform/testing";
import { queueRules } from "./queue-limit";
import { claimRun } from "../features/workers/use-cases";

// Claim, lease renewal and lease release against the exact production DDL (runMigrations), with
// the clock injected so lease expiry and retry backoff are tested at exact instants.

const T0 = new Date("2026-12-21T10:00:00.000Z");
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const retry = defaultFactorifyConfig.retry;

const RunLease = Schema.Struct({
  status: Schema.String,
  attempts: Schema.Number,
  leased_by_worker: Schema.NullOr(Schema.String),
  lease_expires_at: Schema.NullOr(Schema.String),
  not_before: Schema.NullOr(Schema.String),
  last_error: Schema.NullOr(Schema.String),
});

const AttemptRecord = Schema.Struct({
  attempt: Schema.Number,
  status: Schema.String,
  worker_id: Schema.NullOr(Schema.String),
  started_at: Schema.NullOr(Schema.String),
  completed_at: Schema.NullOr(Schema.String),
  output_json: Schema.NullOr(Schema.String),
});

const AttemptEvent = Schema.Struct({ worker_id: Schema.NullOr(Schema.String), payload_json: Schema.String });

const setup = () => Effect.gen(function* () {
  const testDeps = yield* openUseCaseTestDeps();
  const { db, deps } = testDeps;
  yield* addQueue(deps, "default", 64);
  db.raw
    .prepare(
      `INSERT INTO factories (id, name, version, output_type, workflow_name, workflow_version, default_rubric_id, updated_at)
       VALUES ('f1', 'Factory', '1', 'video', 'film', 1, 'rb', '2026-12-01T00:00:00.000Z')`,
    )
    .run();
  return testDeps;
});

const register = (t: UseCaseTestDeps, workerId: string, capabilities: ReadonlyArray<string> = [], maxConcurrency = 4) =>
  t.deps.workerRegistry.register({ workerId, hostSlug: "studio", name: workerId, capabilities, workflows: ["film@1"], maxConcurrency });

const addRun = (
  t: UseCaseTestDeps,
  id: string,
  { queue = "default", needs, createdAt = "2026-12-21T09:00:00.000Z", priority = "normal" }: { readonly queue?: string; readonly needs?: ReadonlyArray<string>; readonly createdAt?: string; readonly priority?: string } = {},
): void =>
  insertRuns(t.db.orm, {
    id,
    queue_id: queue,
    manifest_json: '{"workflow":{"name":"film","version":1}}',
    status: "queued",
    current_stage: "",
    required_capabilities: needs && JSON.stringify(needs),
    created_at: createdAt,
    updated_at: createdAt,
    priority,
  });

const claim = (t: UseCaseTestDeps, workerId: string, now: Date = T0) =>
  Effect.map(t.deps.dispatch.claimNextRun(workerId, { leaseTtlSec: 90, dailySpendCapMillicents: null, queueRules: queueRules(defaultFactorifyConfig), now }), ({ claimed }) => claimed?.job ??
  null);

const lease = (t: UseCaseTestDeps, runId: string) =>
  Schema.decodeUnknownSync(RunLease)(
    t.db.raw
      .prepare(`SELECT status, attempts, leased_by_worker, lease_expires_at, not_before, last_error FROM factory_runs WHERE id = ?`)
      .get(runId),
  );

const attemptRecords = (t: UseCaseTestDeps, runId: string) =>
  Schema.decodeUnknownSync(Schema.Array(AttemptRecord))(
    t.db.raw
      .prepare(
        `SELECT attempt, status, worker_id, started_at, completed_at, output_json FROM run_activities
         WHERE run_id = ? AND activity_kind = 'attempt' ORDER BY attempt`,
      )
      .all(runId),
  );

const decodePayload = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject));

const attemptEvents = (t: UseCaseTestDeps, runId: string) =>
  Schema.decodeUnknownSync(Schema.Array(AttemptEvent))(
    t.db.raw
      .prepare(`SELECT worker_id, payload_json FROM factory_events WHERE run_id = ? AND event_type = 'run_attempt_closed' ORDER BY rowid`)
      .all(runId),
  ).map((event) => ({ workerId: event.worker_id, ...decodePayload(event.payload_json) }));

const reclaim = (t: UseCaseTestDeps, now: Date) =>
  t.deps.dispatch.reclaimStaleWorkers({ ttlSec: 3600, retry, now });

/** Worker w1 claims the next run and loses its lease, `times` times over, each well after the backoff. */
const loseLeases = (t: UseCaseTestDeps, times: number) => Effect.gen(function* () {
  for (let i = 1; i <= times; i += 1) {
    yield* claim(t, "w1", at(i * 1000));
    yield* reclaim(t, at(i * 1000 + 91));
  }
});

const addSpend = (t: UseCaseTestDeps, queueId: string, millicents: number, createdAt: string): void => {
  t.db.raw
    .prepare(
      `INSERT INTO spend_entries (id, run_id, queue_id, factory_id, provider_id, cost_kind, millicents, created_at)
       VALUES (?, 'run_paid', ?, 'f1', 'elevenlabs', 'billed', ?, ?)`,
    )
    .run(`spd_${queueId}_${createdAt}`, queueId, millicents, createdAt);
};

describe("lease renewal", () => {
  // @spec INV-DISPATCH-002
  it.effect("refuses a renewal at or after lease_expires_at and leaves the lease unchanged, before any reclaim", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    expect((yield* claim(t, "w1"))?.id).toBe("run_a");
    const renew = (now: Date, attempt = 1) =>
      Effect.map(t.deps.dispatch.renewLease("w1", { runId: "run_a", attempt, leaseTtlSec: 90, now }), ({ renewed }) => renewed);

    expect(yield* renew(at(89))).toBe(true);
    expect(lease(t, "run_a").lease_expires_at).toBe(at(179).toISOString());

    // Exactly at expiry the boundary belongs to expiry; later is refused too. The reaper never ran.
    expect(yield* renew(at(179))).toBe(false);
    expect(yield* renew(at(500))).toBe(false);
    expect(lease(t, "run_a")).toMatchObject({ status: "running", leased_by_worker: "w1", lease_expires_at: at(179).toISOString() });

    // A stale attempt does not renew either.
    expect(yield* renew(at(100), 2)).toBe(false);
  }));
});

describe("a clock that was ahead", () => {
  const YEAR = 365 * 24 * 3600;
  const heard = (t: UseCaseTestDeps, workerId: string, when: Date): void => {
    t.db.raw.prepare(`UPDATE workers SET last_heartbeat_at = ? WHERE worker_id = ?`).run(when.toISOString(), workerId);
  };
  const sweep = (t: UseCaseTestDeps, now: Date) => t.deps.dispatch.reclaimStaleWorkers({ ttlSec: 90, retry, now });

  // @spec INV-DISPATCH-110
  it.effect("keeps the runs of a worker that died then for no longer than those of any other", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    yield* claim(t, "w1", at(YEAR));
    heard(t, "w1", at(YEAR));
    expect(yield* sweep(t, at(0))).toMatchObject({ offlineWorkers: [], reclaimedRuns: 0 });
    expect(yield* sweep(t, at(90))).toMatchObject({ offlineWorkers: [], reclaimedRuns: 0 });
    expect(yield* sweep(t, at(91))).toMatchObject({ offlineWorkers: ["w1"], reclaimedRuns: 1 });
    expect(lease(t, "run_a")).toMatchObject({ status: "queued", leased_by_worker: null });
  }));

  // @spec INV-DISPATCH-110
  it.effect("keeps a lease from then no longer than the longest there is, when its worker has started again and knows nothing of it", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    yield* claim(t, "w1", at(YEAR));
    for (const [seconds, reclaimedRuns] of [[0, 0], [3599, 0], [3600, 1]] as const) {
      heard(t, "w1", at(seconds));
      expect(yield* sweep(t, at(seconds))).toMatchObject({ offlineWorkers: [], reclaimedRuns });
    }
  }));

  // @spec INV-DISPATCH-110
  it.effect("takes no run from a worker that lives", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    yield* claim(t, "w1", at(YEAR));
    heard(t, "w1", at(YEAR));
    for (let seconds = 0; seconds < 7200; seconds += 30) {
      expect(yield* sweep(t, at(seconds))).toMatchObject({ offlineWorkers: [], reclaimedRuns: 0 });
      heard(t, "w1", at(seconds + 15));
      expect(yield* t.deps.dispatch.renewLease("w1", { runId: "run_a", attempt: 1, leaseTtlSec: 90, now: at(seconds + 15) })).toMatchObject({ renewed: true });
    }
  }));
});

describe("claim order", () => {
  it.effect("takes high priority first, then normal, then any other, and the oldest of each, whatever queue they are on", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1", [], 6);
    yield* addQueue(t.deps, "other", 64);
    addRun(t, "low_old", { priority: "low", createdAt: "2026-12-21T01:00:00.000Z" });
    addRun(t, "odd", { priority: "someday", queue: "other", createdAt: "2026-12-21T02:00:00.000Z" });
    addRun(t, "normal_new", { createdAt: "2026-12-21T05:00:00.000Z" });
    addRun(t, "normal_old", { queue: "other", createdAt: "2026-12-21T04:00:00.000Z" });
    addRun(t, "high_new", { priority: "high", queue: "other", createdAt: "2026-12-21T07:00:00.000Z" });
    addRun(t, "high_old", { priority: "high", createdAt: "2026-12-21T06:00:00.000Z" });

    const order: Array<string | undefined> = [];
    for (let i = 0; i < 6; i += 1) order.push((yield* claim(t, "w1"))?.id);
    expect(order).toEqual(["high_old", "high_new", "normal_old", "normal_new", "low_old", "odd"]);
  }));
});

describe("claim filters", () => {
  // @spec INV-DISPATCH-006
  it.effect("never leases a run that needs a capability the worker did not register, and takes the next run", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w-cpu", ["cpu"]);
    yield* register(t, "w-gpu", ["gpu", "cpu"]);
    addRun(t, "run_render", { needs: ["gpu"], createdAt: "2026-12-21T08:00:00.000Z" });
    addRun(t, "run_script", { createdAt: "2026-12-21T09:00:00.000Z" });

    expect((yield* claim(t, "w-cpu"))?.id).toBe("run_script");
    expect(yield* claim(t, "w-cpu")).toBeNull();
    expect(lease(t, "run_render")).toMatchObject({ status: "queued", attempts: 0 });
    expect((yield* claim(t, "w-gpu"))?.id).toBe("run_render");
  }));

  // @spec INV-DISPATCH-006
  it.effect("lets a worker with no registered capabilities take only runs that need none", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w-bare");
    addRun(t, "run_render", { needs: ["gpu"], createdAt: "2026-12-21T07:00:00.000Z" });
    addRun(t, "run_publish", { needs: [], createdAt: "2026-12-21T08:00:00.000Z" });
    addRun(t, "run_script", { createdAt: "2026-12-21T09:00:00.000Z" });

    expect((yield* claim(t, "w-bare"))?.id).toBe("run_publish");
    expect((yield* claim(t, "w-bare"))?.id).toBe("run_script");
    expect(yield* claim(t, "w-bare")).toBeNull();
  }));

  // @spec INV-DISPATCH-006
  it.effect("wants a worker with every capability a run was put down for", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w-gpu", ["gpu"]);
    yield* register(t, "w-both", ["gpu", "cpu"]);
    addRun(t, "run_mixed", { needs: ["cpu", "gpu"] });

    expect(yield* claim(t, "w-gpu")).toBeNull();
    expect(lease(t, "run_mixed")).toMatchObject({ status: "queued", attempts: 0 });
    expect((yield* claim(t, "w-both"))?.id).toBe("run_mixed");
  }));

  // @spec INV-DISPATCH-053
  it.effect("leases nothing to a worker that is draining or offline, or was never registered", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    for (const status of ["draining", "offline"]) {
      t.db.raw.prepare(`UPDATE workers SET status = ? WHERE worker_id = 'w1'`).run(status);
      expect(yield* claim(t, "w1"), status).toBeNull();
    }
    expect(yield* claim(t, "nobody")).toBeNull();
    expect(lease(t, "run_a")).toMatchObject({ status: "queued", attempts: 0 });
  }));

  // @spec INV-DISPATCH-002
  it.effect("fences renewal by attempt when one worker holds the run again, and gives the expiry instant to the reaper", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    yield* claim(t, "w1");
    const holds = (attempt: number, now: Date) => holdsRunLease(t.db.orm, { runId: "run_a", workerId: "w1", attempt, at: now.toISOString() });
    expect([holds(1, at(89)), holds(1, at(90))]).toEqual([true, false]);
    yield* reclaim(t, at(90));
    expect(lease(t, "run_a").status).toBe("queued");

    yield* claim(t, "w1", at(200));
    const renewed = (attempt: number) =>
      Effect.map(t.deps.dispatch.renewLease("w1", { runId: "run_a", attempt, leaseTtlSec: 90, now: at(210) }), ({ renewed }) => renewed);
    expect([yield* renewed(1), yield* renewed(3), yield* renewed(2)]).toEqual([false, false, true]);
  }));

  // @spec INV-DISPATCH-006
  it.effect("trusts the registered capabilities, not the ones a claim request names", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w-cpu", ["cpu"]);
    addRun(t, "run_render", { needs: ["gpu"] });
    const out = yield* claimRun.execute(t.deps, { workerId: "w-cpu", capabilities: ["gpu"] });
    expect(out.output).toEqual({ job: null });
    expect(lease(t, "run_render").status).toBe("queued");
  }));

  // @spec INV-DISPATCH-007
  it.effect("returns no job and changes nothing once a worker holds its registered max_concurrency of running leases", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1", [], 1);
    addRun(t, "run_a", { createdAt: "2026-12-21T08:00:00.000Z" });
    addRun(t, "run_b", { createdAt: "2026-12-21T09:00:00.000Z" });
    expect((yield* claim(t, "w1"))?.id).toBe("run_a");

    expect(yield* claim(t, "w1")).toBeNull();
    expect(lease(t, "run_b")).toMatchObject({ status: "queued", attempts: 0, leased_by_worker: null });
    expect(attemptRecords(t, "run_b")).toEqual([]);

    // Once its lease is no longer running the worker has room again.
    t.db.raw.prepare(`UPDATE factory_runs SET status = 'waiting-human-review' WHERE id = 'run_a'`).run();
    expect((yield* claim(t, "w1"))?.id).toBe("run_b");
  }));

  // @spec INV-DISPATCH-008
  it.effect("skips a queue already running max_concurrency runs and leases from the next eligible queue", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    yield* addQueue(t.deps, "q-one", 1);
    yield* addQueue(t.deps, "q-two", 2);
    addRun(t, "run_one_a", { queue: "q-one", createdAt: "2026-12-21T06:00:00.000Z" });
    addRun(t, "run_one_b", { queue: "q-one", createdAt: "2026-12-21T07:00:00.000Z" });
    addRun(t, "run_two_a", { queue: "q-two", createdAt: "2026-12-21T08:00:00.000Z" });

    expect((yield* claim(t, "w1"))?.id).toBe("run_one_a");
    expect((yield* claim(t, "w1"))?.id).toBe("run_two_a");
    expect(yield* claim(t, "w1")).toBeNull();
    expect(lease(t, "run_one_b").status).toBe("queued");
  }));

  // @spec INV-DISPATCH-008
  it.effect("skips a queue whose billed spend since UTC midnight reached its cap; no cap is no limit and a cap of 0 admits nothing", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    yield* t.deps.dispatch.createOrUpdateQueue({ id: "q-capped", kind: "intake", maxConcurrency: 4, spendCapMillicents: 1000 });
    yield* t.deps.dispatch.createOrUpdateQueue({ id: "q-zero", kind: "intake", maxConcurrency: 4, spendCapMillicents: 0 });
    yield* t.deps.dispatch.createOrUpdateQueue({ id: "q-yesterday", kind: "intake", maxConcurrency: 4, spendCapMillicents: 1000 });
    addRun(t, "run_capped", { queue: "q-capped", createdAt: "2026-12-21T06:00:00.000Z" });
    addRun(t, "run_zero", { queue: "q-zero", createdAt: "2026-12-21T07:00:00.000Z" });
    addRun(t, "run_yesterday", { queue: "q-yesterday", createdAt: "2026-12-21T08:00:00.000Z" });
    addRun(t, "run_uncapped", { queue: "default", createdAt: "2026-12-21T09:00:00.000Z" });
    addSpend(t, "q-capped", 600, "2026-12-21T01:00:00.000Z");
    addSpend(t, "q-capped", 400, "2026-12-21T02:00:00.000Z");
    addSpend(t, "q-yesterday", 5000, "2026-12-20T23:59:59.000Z");
    addSpend(t, "default", 1_000_000, "2026-12-21T03:00:00.000Z");

    expect((yield* claim(t, "w1"))?.id).toBe("run_yesterday");
    expect((yield* claim(t, "w1"))?.id).toBe("run_uncapped");
    expect(yield* claim(t, "w1")).toBeNull();
    expect([lease(t, "run_capped").status, lease(t, "run_zero").status]).toEqual(["queued", "queued"]);

    // A new UTC day starts a new allowance.
    expect((yield* claim(t, "w1", new Date("2026-12-22T00:00:01.000Z")))?.id).toBe("run_capped");
  }));
});

describe("why a queued run is not claimed", () => {
  const limits = { dailySpendCapMillicents: 1_000, queueRules: queueRules(defaultFactorifyConfig) };
  const explain = (t: UseCaseTestDeps, runId = "run_a", now: Date = T0) => Effect.gen(function* () {
    const row = must(yield* t.deps.dispatch.getRun(runId), "the run");
    const workers = yield* t.deps.workerRegistry.list();
    return yield* t.deps.dispatch.explainClaim(row, workers.map(({ worker_id }) => worker_id), { ...limits, now });
  });
  const claimed = (t: UseCaseTestDeps, now: Date = T0) =>
    Effect.map(t.deps.dispatch.claimNextRun("w1", { ...limits, leaseTtlSec: 90, now }), ({ claimed }) => claimed?.job.id);
  const set = (t: UseCaseTestDeps, sql: string) => t.db.raw.exec(sql);
  const nothing = {
    retryAt: undefined,
    workflow: "film@1",
    needs: [],
    dailyCap: undefined,
    queue: undefined,
    workers: [{ workerId: "w1", stop: undefined, lack: undefined }],
    ahead: 0,
  };

  // @spec INV-DISPATCH-006
  // @spec INV-DISPATCH-007
  // @spec INV-DISPATCH-008
  // @spec INV-DISPATCH-056
  // @spec INV-DISPATCH-085
  it.effect.each([
    ["nothing", () => {}, {}, true],
    ["its retry is not due", (t) => set(t, `UPDATE factory_runs SET not_before = '${at(30).toISOString()}'`), { retryAt: at(30).toISOString() }, false],
    ["its retry waits for as long as one may", (t) => set(t, `UPDATE factory_runs SET not_before = '${at(86_400).toISOString()}'`), { retryAt: at(86_400).toISOString() }, false],
    ["its retry was dated by a clock that was years ahead", (t) => set(t, `UPDATE factory_runs SET not_before = '2036-01-01T00:00:30.000Z'`), {}, true],
    ["its retry is due", (t) => set(t, `UPDATE factory_runs SET not_before = '${T0.toISOString()}'`), {}, true],
    ["the day's cap is spent", (t) => addSpend(t, "other", 1_000, T0.toISOString()), { dailyCap: { spentMillicents: 1_000, capMillicents: 1_000 } }, false],
    ["the day's cap was spent yesterday", (t) => addSpend(t, "other", 1_000, "2026-12-20T23:59:59.999Z"), {}, true],
    ["its queue is paused", (t) => set(t, `UPDATE queues SET status = 'paused'`), { queue: { reason: "paused" } }, false],
    ["its queue is draining", (t) => set(t, `UPDATE queues SET status = 'draining'`), { queue: { reason: "draining" } }, false],
    ["its queue is gone", (t) => set(t, `DELETE FROM queues`), { queue: { reason: "missing" } }, false],
    ["its queue takes nothing", (t) => set(t, `UPDATE queues SET max_concurrency = 0`), { queue: { reason: "full", running: 0, limit: 0 } }, false],
    [
      "its queue has spent its cap",
      (t) => {
        set(t, `UPDATE queues SET spend_cap_millicents = 50`);
        addSpend(t, "default", 60, T0.toISOString());
      },
      { queue: { reason: "spent", spentMillicents: 60, capMillicents: 50 } },
      false,
    ],
    ["the worker is offline", (t) => set(t, `UPDATE workers SET status = 'offline'`), { workers: [{ workerId: "w1", stop: { reason: "offline" }, lack: undefined }] }, false],
    ["the worker is draining", (t) => set(t, `UPDATE workers SET status = 'draining'`), { workers: [{ workerId: "w1", stop: { reason: "draining" }, lack: undefined }] }, false],
    ["the worker holds all it may", (t) => set(t, `UPDATE workers SET max_concurrency = 0`), { workers: [{ workerId: "w1", stop: { reason: "full", holds: 0, atMost: 0 }, lack: undefined }] }, false],
    ["the worker has another version", (t) => set(t, `UPDATE workers SET workflows_json = '["film@2"]'`), { workers: [{ workerId: "w1", stop: undefined, lack: { reason: "workflow" } }] }, false],
    [
      "the worker cannot do its next step",
      (t) => set(t, `UPDATE factory_runs SET required_capabilities = '["gpu","render","editor"]'`),
      {
        needs: ["gpu", "render", "editor"],
        workers: [{ workerId: "w1", stop: undefined, lack: { reason: "capabilities", missing: ["gpu", "editor"] } }],
      },
      false,
    ],
  ] satisfies ReadonlyArray<readonly [string, (t: UseCaseTestDeps) => void, object, boolean]>)(
    "says the same as the claim does when %s",
    ([, change, expected, taken]) => Effect.gen(function* () {
      const t = yield* setup();
      yield* register(t, "w1", ["render"]);
      addRun(t, "run_a");
      change(t);
      expect(yield* explain(t)).toEqual({ ...nothing, ...expected });
      expect(yield* claimed(t)).toBe(taken ? "run_a" : undefined);
    }),
  );

  it.effect("counts the runs that a worker for it takes first, in the order of the claim", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1", ["render"]);
    addRun(t, "run_old", { createdAt: "2026-12-21T07:00:00.000Z" });
    addRun(t, "run_gpu", { createdAt: "2026-12-21T07:30:00.000Z", needs: ["gpu"] });
    addRun(t, "run_a", { createdAt: "2026-12-21T08:00:00.000Z" });
    addRun(t, "run_new");
    expect((yield* explain(t)).ahead).toBe(1);
    expect((yield* explain(t, "run_new")).ahead).toBe(2);
    set(t, `UPDATE factory_runs SET priority = 'high' WHERE id = 'run_new'`);
    expect((yield* explain(t)).ahead).toBe(2);
    expect((yield* explain(t, "run_new")).ahead).toBe(0);

    // What waits on another queue is only before it while that queue lets it go.
    set(t, `INSERT INTO queues (id, kind, status, max_concurrency, updated_at) VALUES ('other', 'intake', 'active', 1, '')`);
    addRun(t, "run_other", { createdAt: "2026-12-21T06:00:00.000Z", queue: "other" });
    expect((yield* explain(t)).ahead).toBe(3);
    set(t, `UPDATE queues SET spend_cap_millicents = 0 WHERE id = 'other'`);
    expect((yield* explain(t)).ahead).toBe(2);
    // It is in no line while it may not be claimed.
    set(t, `UPDATE queues SET status = 'paused' WHERE id = 'default'`);
    expect((yield* explain(t)).ahead).toBe(0);
  }));

  it.effect("groups the queued runs that no worker could ever take by what is missing", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1", ["render"]);
    yield* register(t, "w2", ["render", "gpu"]);
    const unserved = (...workerIds: ReadonlyArray<string>) => t.deps.dispatch.unservedRuns(workerIds);
    addRun(t, "run_a");
    addRun(t, "run_b", { needs: ["gpu", "render", "editor"] });
    addRun(t, "run_c", { needs: ["editor", "gpu"], createdAt: "2026-12-21T07:00:00.000Z" });
    set(t, `UPDATE factory_runs SET manifest_json = '{"workflow":{"name":"film","version":2}}', not_before = '2999-01-01' WHERE id = 'run_b'`);
    expect(yield* unserved("w1", "w2")).toEqual([
      { workflow: "film@1", missing: ["editor"], runIds: ["run_c"] },
      { workflow: "film@2", missing: undefined, runIds: ["run_b"] },
    ]);
    expect(yield* unserved("w1")).toContainEqual({ workflow: "film@1", missing: ["editor", "gpu"], runIds: ["run_c"] });
    expect((yield* unserved()).map(({ workflow, runIds }) => [workflow, runIds])).toEqual([["film@1", ["run_c", "run_a"]], ["film@2", ["run_b"]]]);
  }));
});

describe("retry backoff", () => {
  // @spec INV-DISPATCH-085
  it.effect("takes a run whose retry was dated by a clock that was years ahead, once the clock is put right", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    yield* claim(t, "w1");
    // The machine started with a wrong date: the lease is over, and the retry is dated in that year.
    yield* reclaim(t, new Date("2036-01-01T00:00:00.000Z"));
    yield* reclaim(t, at(600));
    yield* register(t, "w1");
    expect((yield* claim(t, "w1", at(24 * 3600)))?.id).toBe("run_a");
  }));

  // @spec INV-DISPATCH-009
  it.effect("requeues a lost lease with not_before = now + min(max, initial x coefficient^(attempts - 1)) and claims it only from then", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    expect((yield* claim(t, "w1"))?.attempts).toBe(1);

    // The lease (90 s) expires; the reaper requeues the run 30 s out (attempt 1).
    yield* reclaim(t, at(91));
    expect(lease(t, "run_a")).toMatchObject({ status: "queued", attempts: 1, leased_by_worker: null, not_before: at(121).toISOString() });
    expect(yield* claim(t, "w1", at(120))).toBeNull();
    expect(lease(t, "run_a").status).toBe("queued");
    const second = yield* claim(t, "w1", at(121));
    expect(second?.attempts).toBe(2);
    expect(lease(t, "run_a").not_before).toBeNull();

    // The second loss waits twice as long.
    yield* reclaim(t, at(212));
    expect(lease(t, "run_a").not_before).toBe(at(272).toISOString());
  }));

  // @spec INV-DISPATCH-009
  // @spec INV-WF-010
  it.effect("queues a run at once when its worker deregisters, however often, and counts none of those attempts", () => Effect.gen(function* () {
    const t = yield* setup();
    addRun(t, "run_a");
    const stops = 2 * retry.maxAttempts;
    for (let stop = 1; stop <= stops; stop += 1) {
      yield* register(t, "w1");
      expect((yield* claim(t, "w1", at(stop)))?.attempts).toBe(stop);
      expect(yield* t.deps.dispatch.deregisterWorker("w1", retry, at(stop))).toMatchObject({ requeued: 1, deadLettered: 0 });
      expect(lease(t, "run_a")).toMatchObject({ status: "queued", not_before: null, leased_by_worker: null });
    }
    expect(attemptsUsed(t.db.orm, "run_a", { at: at(stops).toISOString() })).toEqual({ used: 0, made: 0 });
    // It still has every try there is for a worker that goes away without a word.
    yield* register(t, "w1");
    yield* loseLeases(t, retry.maxAttempts - 1);
    expect(lease(t, "run_a")).toMatchObject({ status: "queued", attempts: stops + retry.maxAttempts - 1 });
    yield* claim(t, "w1", at(9000));
    yield* reclaim(t, at(9091));
    expect(lease(t, "run_a")).toMatchObject({ status: "failed", last_error: "max_attempts_exceeded" });
  }));

  // @spec INV-DISPATCH-009
  it.effect("caps the backoff at max_interval and dead-letters the lease loss at max_attempts", () => Effect.gen(function* () {
    expect([1, 2, 3, 4, 5, 6, 10].map((attempts) => retryDelaySec(attempts, retry))).toEqual([30, 60, 120, 240, 480, 600, 600]);
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    yield* loseLeases(t, retry.maxAttempts - 1);
    expect(lease(t, "run_a")).toMatchObject({ status: "queued", attempts: retry.maxAttempts - 1 });
    yield* claim(t, "w1", at(9000));
    yield* reclaim(t, at(9091));
    expect(lease(t, "run_a")).toMatchObject({ status: "failed", last_error: "max_attempts_exceeded", leased_by_worker: null, not_before: null });
  }));
});

/** Claims run on the fixed test clock, completions on the wall clock: keep the lease live for them (INV-DISPATCH-011). */
const extendLease = (t: UseCaseTestDeps, runId: string): void => {
  t.db.raw.prepare(`UPDATE factory_runs SET lease_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = ?`).run(runId);
};

describe("attempt records", () => {
  // @spec INV-DISPATCH-003
  it.effect("opens one attempt record per claim and closes it with its outcome and one event naming the attempt and its worker", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    yield* register(t, "w2");
    addRun(t, "run_a");

    yield* claim(t, "w1");
    expect(attemptRecords(t, "run_a")).toEqual([
      { attempt: 1, status: "running", worker_id: "w1", started_at: T0.toISOString(), completed_at: null, output_json: null },
    ]);

    // Expiry: attempt 1 closes timed_out, the run is requeued.
    yield* reclaim(t, at(91));
    yield* claim(t, "w2", at(200));
    // Deregistration: attempt 2 is released, and the run is queued again at once.
    yield* t.deps.dispatch.deregisterWorker("w2", retry, at(210));
    yield* claim(t, "w1", at(220));

    expect(attemptRecords(t, "run_a").map((r) => [r.attempt, r.status, r.worker_id, r.output_json])).toEqual([
      [1, "timed_out", "w1", '{"outcome":"requeued"}'],
      [2, "cancelled", "w2", '{"outcome":"released"}'],
      [3, "running", "w1", null],
    ]);
    expect(attemptEvents(t, "run_a")).toEqual([
      { workerId: "w1", attempt: 1, previousWorkerId: "w1", outcome: "requeued" },
      { workerId: "w2", attempt: 2, previousWorkerId: "w2", outcome: "released" },
    ]);

    // Completion closes the attempt with its verdict, in the completion's transaction.
    extendLease(t, "run_a");
    yield* t.deps.queueAndon.completeWorkerRun("w1", { runId: "run_a", attempt: 3, stageId: "script", ok: true, durationMs: 10 });
    expect(attemptRecords(t, "run_a")[2]).toMatchObject({ attempt: 3, status: "completed", output_json: '{"outcome":"passed"}' });
    expect(attemptEvents(t, "run_a")[2]).toEqual({ workerId: "w1", attempt: 3, previousWorkerId: "w1", outcome: "passed" });
  }));

  // @spec INV-DISPATCH-003
  it.effect("closes a dead-lettered or failed attempt with that outcome", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_dead");
    addRun(t, "run_failed", { createdAt: "2026-12-21T09:30:00.000Z" });

    yield* loseLeases(t, retry.maxAttempts);
    expect(attemptRecords(t, "run_dead").at(-1)).toMatchObject({ attempt: 5, status: "timed_out", output_json: '{"outcome":"dead_lettered"}' });
    expect(attemptEvents(t, "run_dead").at(-1)).toEqual({ workerId: "w1", attempt: 5, previousWorkerId: "w1", outcome: "dead_lettered" });

    yield* register(t, "w1");
    yield* claim(t, "w1", at(6000));
    extendLease(t, "run_failed");
    yield* t.deps.queueAndon.completeWorkerRun("w1", { runId: "run_failed", attempt: 1, stageId: "script", ok: false, durationMs: 10 });
    expect(attemptRecords(t, "run_failed")).toMatchObject([{ attempt: 1, status: "failed", output_json: '{"outcome":"failed"}' }]);
    expect(attemptEvents(t, "run_failed")).toEqual([{ workerId: "w1", attempt: 1, previousWorkerId: "w1", outcome: "failed" }]);
  }));
});

const RunEvent = Schema.Struct({ event_type: Schema.String, actor: Schema.String, payload_json: Schema.String });

/** The run's transition events (run_cancelled, run_dead_lettered, ...) after its claim, in order. */
const releaseEvents = (t: UseCaseTestDeps, runId: string) =>
  Schema.decodeUnknownSync(Schema.Array(RunEvent))(
    t.db.raw
      .prepare(
        `SELECT event_type, actor, payload_json FROM factory_events
         WHERE run_id = ? AND event_type IN ('run_cancelled', 'run_transitioned', 'run_dead_lettered') ORDER BY rowid`,
      )
      .all(runId),
  ).map((event) => {
    const { toStatus, kind, reason } = decodePayload(event.payload_json);
    return { type: event.event_type, actor: event.actor, toStatus, kind, reason };
  });

const cancelSignals = (t: UseCaseTestDeps, runId: string) =>
  t.db.raw
    .prepare(`SELECT status FROM workflow_signals WHERE run_id = ? AND signal_name = '__cancel' ORDER BY rowid`)
    .all(runId)
    .map((row) => row.status);

describe("cancel requests on a released lease", () => {
  // @spec INV-DISPATCH-004
  it.effect("ends an expired or deregistered run holding a cancel request cancelled, not requeued or dead-lettered", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    yield* register(t, "w2");
    addRun(t, "run_expired");
    addRun(t, "run_dereg", { createdAt: "2026-12-21T09:20:00.000Z" });
    expect((yield* claim(t, "w1"))?.id).toBe("run_expired");
    expect((yield* claim(t, "w2"))?.id).toBe("run_dereg");
    for (const runId of ["run_expired", "run_dereg"]) {
      const out = yield* requestRunCancel(t.db.orm, { runId, actor: "operator:jo", reason: "wrong brief", at: at(10).toISOString() });
      expect(out.status).toBe("cancel_requested");
    }

    // The workers vanish: w2 deregisters, then the reaper finds the other lease expired.
    const released = yield* t.deps.dispatch.deregisterWorker("w2", retry, at(20));
    expect(released).toMatchObject({ requeued: 0, deadLettered: 0, cancelled: 1 });
    const reclaimed = yield* reclaim(t, at(91));
    expect(reclaimed).toMatchObject({ reclaimedRuns: 0, deadLetteredRuns: 0, cancelledRuns: 1 });

    for (const [runId, kind, actor, attempt, worker] of [
      ["run_expired", "reclaim", "system:reaper", 1, "w1"],
      ["run_dereg", "release", "worker:w2", 1, "w2"],
    ] as const) {
      expect(lease(t, runId), runId).toMatchObject({ status: "cancelled", leased_by_worker: null, lease_expires_at: null, not_before: null });
      expect(releaseEvents(t, runId), runId).toEqual([
        { type: "run_cancelled", actor, toStatus: "cancelled", kind, reason: "cancel_requested" },
      ]);
      expect(attemptRecords(t, runId), runId).toMatchObject([{ attempt, status: "cancelled", output_json: '{"outcome":"cancelled"}' }]);
      expect(attemptEvents(t, runId), runId).toEqual([{ workerId: worker, attempt, previousWorkerId: worker, outcome: "cancelled" }]);
      // The request is consumed by the cancellation, so nothing is left pending.
      expect(cancelSignals(t, runId), runId).toEqual(["consumed"]);
    }
    // Nothing was put back on the queue: no worker can claim the cancelled runs.
    expect(yield* claim(t, "w1", at(3600))).toBeNull();
  }));

  // @spec INV-DISPATCH-004
  it.effect("ends a run that is asked to cancel cancelled also when its last attempt loses the lease", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    yield* loseLeases(t, retry.maxAttempts - 1);
    yield* claim(t, "w1", at(9000));
    yield* requestRunCancel(t.db.orm, { runId: "run_a", actor: "operator:jo", at: at(9010).toISOString() });
    yield* reclaim(t, at(9091));
    expect(lease(t, "run_a")).toMatchObject({ status: "cancelled", attempts: retry.maxAttempts, last_error: null });
    expect(attemptRecords(t, "run_a").at(-1)).toMatchObject({ status: "cancelled", output_json: '{"outcome":"cancelled"}' });
  }));

  // @spec INV-DISPATCH-003
  it.effect("closes a completed attempt that honoured a cancel request with outcome cancelled", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    yield* claim(t, "w1");
    yield* requestRunCancel(t.db.orm, { runId: "run_a", actor: "operator", at: at(10).toISOString() });
    extendLease(t, "run_a");
    const done = yield* t.deps.queueAndon.completeWorkerRun("w1", { runId: "run_a", attempt: 1, stageId: "script", ok: false, durationMs: 10 });
    expect(done.status).toBe("cancelled");
    expect(attemptRecords(t, "run_a")).toMatchObject([{ attempt: 1, status: "cancelled", output_json: '{"outcome":"cancelled"}' }]);
  }));

  // A cancelled attempt reports ok false (errorSignature cancel_requested). Counted as a stage
  // failure, three cancellations in a row (a cancel_other schedule, an operator) paused the queue.
  it.effect("does not count a completion that ended the run cancelled toward the queue's andon", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    const runIds = ["run_a", "run_b", "run_c"];
    runIds.forEach((id, i) => addRun(t, id, { createdAt: `2026-12-21T09:0${i}:00.000Z` }));
    for (const runId of runIds) {
      expect((yield* claim(t, "w1"))?.id).toBe(runId);
      yield* requestRunCancel(t.db.orm, { runId, actor: "system:scheduler", reason: "schedule_overlap", at: at(5).toISOString() });
      extendLease(t, runId);
      const done = yield* t.deps.queueAndon.completeWorkerRun("w1", {
        runId,
        attempt: 1,
        stageId: "script",
        ok: false,
        durationMs: 10,
        errorSignature: "cancel_requested",
      });
      expect(done).toEqual({ status: "cancelled", andonTriggered: false });
    }
    expect(t.db.raw.prepare(`SELECT status, consecutive_failures FROM queues WHERE id = 'default'`).get()).toEqual({
      status: "active",
      consecutive_failures: 0,
    });
  }));

  // @spec INV-DISPATCH-004
  it.effect("still requeues a released run that holds no cancel request", () => Effect.gen(function* () {
    const t = yield* setup();
    yield* register(t, "w1");
    addRun(t, "run_a");
    yield* claim(t, "w1");
    expect(yield* reclaim(t, at(91))).toMatchObject({ reclaimedRuns: 1, cancelledRuns: 0 });
    expect(lease(t, "run_a").status).toBe("queued");
  }));
});
