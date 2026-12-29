import type { SQLOutputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { defaultFactorifyConfig } from "@factorify/config";
import { requestRunCancel } from "@domains/factory-runs";
import { parseJson } from "@factorify/testing/testing";
import { proposeUniqueTopics } from "./propose-topics";
import { type AttemptCompletion, parseCsvToItems } from "./queues-andon";
import { QueuePushBodySchema } from "../platform/schemas";
import { addFactories, openFactoryTestDeps, pushRun, registerArticleWorker, T0 } from "./run-workflow/testing";
import { addQueue, fixedConfigStore } from "../platform/testing";
import { listQueues } from "../features/queues/use-cases";
import { claimRun } from "../features/workers/use-cases";

const itemsOf = (csv: string) => Effect.runSync(parseCsvToItems(csv));

describe("parseCsvToItems", () => {
  it("keeps every data row so an oversized CSV reaches the batch limit instead of being cut short", () => {
    const rows = Array.from({ length: 501 }, (_, i) => `topic ${i}`);
    const items = itemsOf(["title", ...rows].join("\n"));
    expect(items).toHaveLength(501);
  });

  it("keeps a comma inside a quoted field as part of that field", () => {
    const items = itemsOf('title,notes\n"Volcanoes, explained","say ""hello"", then go"\n');
    expect(items.map((item) => ({ title: item.title, payload: parseJson(item.payloadJson) }))).toEqual([
      { title: "Volcanoes, explained", payload: { title: "Volcanoes, explained", notes: 'say "hello", then go' } },
    ]);
  });

  it("reads a quoted field that spans a line break as one row", () => {
    const items = itemsOf('title,notes\r\nRivers,"line one\nline two"\r\nLakes,short\r\n');
    expect(items.map((item) => ({ title: item.title, payload: parseJson(item.payloadJson) }))).toEqual([
      { title: "Rivers", payload: { title: "Rivers", notes: "line one\nline two" } },
      { title: "Lakes", payload: { title: "Lakes", notes: "short" } },
    ]);
  });

  it("drops prototype-named headers, falls back to topic or name for the title, then to the row number", () => {
    const items = itemsOf("__proto__,constructor,topic,name\nx,y,Rivers,\nx,y,,Lakes\nx,y,,\n");
    expect(items.map((item) => ({ title: item.title, payload: parseJson(item.payloadJson) }))).toEqual([
      { title: "Rivers", payload: { topic: "Rivers", name: "" } },
      { title: "Lakes", payload: { topic: "", name: "Lakes" } },
      { title: "Item 3", payload: { topic: "", name: "" } },
    ]);
  });

  // @spec INV-DISPATCH-100
  it.each([
    ["semicolons, as a European spreadsheet writes it", '\uFEFFtitle;notes\r\n"Tea; milk";1,5\r\nCoffee;\r\n', "Tea; milk"],
    ["tabs, as cells are pasted", "title\tnotes\nTea; milk\t1,5\nCoffee\t\n", "Tea; milk"],
    ["commas, though a heading holds a semicolon", '"title",notes,"a;b"\n"Tea, milk","1,5",\nCoffee,,\n', "Tea, milk"],
  ])("takes cells that are separated by %s", (_, csv, title) => {
    expect(itemsOf(csv).map((item) => [item.title, parseJson(item.payloadJson)])).toMatchObject([
      [title, { title, notes: "1,5" }],
      ["Coffee", { title: "Coffee", notes: "" }],
    ]);
  });

  // @spec INV-DISPATCH-100
  it("takes a whole line for one cell where the first line names one column", () => {
    expect(itemsOf('title\nVolcanoes, explained; again\n"Rivers, ""too"""\n').map((item) => item.title)).toEqual(["Volcanoes, explained; again", 'Rivers, "too"']);
  });

  // It once took every line up to the next quote for one cell.
  it("takes a quote in the middle of a cell for a quote", () => {
    const items = itemsOf('title,notes\nA 5" pipe,brass\nA 6" pipe, "steel, new"\n');
    expect(items.map((item) => [item.title, parseJson(item.payloadJson)])).toEqual([
      ['A 5" pipe', { title: 'A 5" pipe', notes: "brass" }],
      ['A 6" pipe', { title: 'A 6" pipe', notes: "steel, new" }],
    ]);
  });

  // @spec INV-DISPATCH-100
  it("finds the column of the title whatever its case", () => {
    expect(itemsOf("NAME, Topic , Title\nx,Rivers,Tea\ny,Lakes,\nz,,\n").map((item) => item.title)).toEqual(["Tea", "Lakes", "z"]);
  });

  it("skips blank lines and returns nothing without a data row", () => {
    expect(itemsOf("title\n\n  \n")).toEqual([]);
    expect(itemsOf("title\n\nA\n\nB\n").map((i) => i.title)).toEqual(["A", "B"]);
  });

  // @spec INV-DISPATCH-100
  it.effect.each([
    ["title,notes\r\n\r\nTea,\"milk\nand sugar\"\r\nCoffee,black, no sugar\r\n", 5, "no sugar"],
    ["title;notes;\nTea;milk;hot\n", 2, "hot"],
  ] as const)("refuses a line with a cell that no heading is over, and says which: %j", ([csv, line, cell]) => Effect.gen(function* () {
    const refusal = yield* Effect.flip(parseCsvToItems(csv));
    expect(refusal.code).toBe("bad_request");
    expect(refusal.message).toContain(`Line ${line} has a cell under no heading ("${cell}")`);
  }));

  it("takes a line that ends in empty cells, as some spreadsheets write it", () => {
    expect(itemsOf("title,notes\nTea,milk,,\n")).toMatchObject([{ title: "Tea" }]);
  });
});

const FACTORY = "example-editorial";

afterEach(() => {
  vi.useRealTimers();
});

/** A control plane with one online worker "w1" and the default queue, at a fixed clock. */
const setup = (config = defaultFactorifyConfig) => Effect.gen(function* () {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  const testDb = yield* openFactoryTestDeps(fixedConfigStore(config));
  const { deps, db } = testDb;
  yield* addQueue(deps, "default", 4);
  yield* registerArticleWorker(deps);

  /** Gives the factory an active arm. */
  const addArm = (id: string, slug = id, config: object = {}) =>
    db.raw
      .prepare(`INSERT INTO bandit_arms (id, factory_id, slug, config_json, updated_at) VALUES (?, ?, ?, ?, 'then')`)
      .run(id, FACTORY, slug, JSON.stringify(config));
  const push = (runId: string) => pushRun(deps, runId);
  const claim = () => Effect.gen(function* () {
    const { job } = yield* claimRun.run(deps, { workerId: "w1" });
    if (!job) throw new Error("expected a job to claim");
    return job;
  });
  const complete = (input: Omit<AttemptCompletion, "stageId" | "durationMs">) =>
    deps.queueAndon.completeWorkerRun("w1", { stageId: "publish", durationMs: 10, ...input });
  const row = (runId: string) => db.raw.prepare(`SELECT * FROM factory_runs WHERE id = ?`).get(runId);
  const spendOf = (runId: string) =>
    Number(db.raw.prepare(`SELECT COALESCE(SUM(millicents), 0) AS total FROM spend_entries WHERE run_id = ?`).get(runId)?.["total"]);
  const runCount = () => Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs`).get()?.["n"]);
  const eventsOf = (runId: string, eventType: string) =>
    db.raw
      .prepare(`SELECT payload_json FROM factory_events WHERE run_id = ? AND event_type = ? ORDER BY rowid`)
      .all(runId, eventType)
      .map((event) => parseJson(String(event["payload_json"])));
  const attemptRecord = (runId: string, attempt: number) =>
    db.raw
      .prepare(
        `SELECT status, output_json, failure_json FROM run_activities WHERE run_id = ? AND activity_kind = 'attempt' AND attempt = ?`,
      )
      .get(runId, attempt);
  return { ...testDb, addArm, push, claim, complete, row, spendOf, runCount, eventsOf, attemptRecord };
});

/** Seconds a requeued run waits: from its requeue (updated_at) to not_before. */
const backoffSec = (row: Readonly<Record<string, SQLOutputValue>> | undefined): number =>
  (Date.parse(String(row?.["not_before"])) - Date.parse(String(row?.["updated_at"]))) / 1000;

describe("completeWorkerRun retries", () => {
  // @spec INV-DISPATCH-010
  it.effect("requeues a retryable failure below max_attempts with the retry backoff and records the failure on the attempt", () => Effect.gen(function* () {
    const { addArm, push, claim, complete, row, spendOf, eventsOf, attemptRecord, db } = yield* setup();
    addArm("default");
    const arm = () => db.raw.prepare(`SELECT trials, successes, total_cost_millicents FROM bandit_arms WHERE id = 'default'`).get();
    const reward = () => db.raw.prepare(`SELECT reward_sum FROM bandit_arms WHERE id = 'default'`).get();
    yield* push("r1");
    const job = yield* claim();
    expect(job.attempts).toBe(1);

    const out = yield* complete({ runId: "r1", attempt: 1, ok: false, retryable: true, errorSignature: "provider_503", errorMessage: "Provider 503", costMillicents: 200 });
    expect(out.status).toBe("queued");
    const requeued = row("r1");
    expect(requeued).toMatchObject({
      status: "queued",
      leased_by_worker: null,
      lease_expires_at: null,
      attempts: 1,
      last_error: "Provider 503",
      cost_millicents: 200,
    });
    // [retry] defaults: 30 s after the first attempt.
    expect(backoffSec(requeued)).toBe(30);
    expect(spendOf("r1")).toBe(200);
    // The run is not finished, so its arm records the attempt's cost but no trial.
    expect(arm()).toEqual({ trials: 0, successes: 0, total_cost_millicents: 200 });
    // The failure is recorded on the attempt it ended, in the transition's event.
    expect(eventsOf("r1", "run_transitioned")).toEqual([
      expect.objectContaining({
        fromStatus: "running",
        toStatus: "queued",
        attempt: 1,
        outcome: "requeued",
        retryable: true,
        errorSignature: "provider_503",
        errorMessage: "Provider 503",
        notBefore: requeued?.["not_before"],
      }),
    ]);
    expect(eventsOf("r1", "run_failed")).toEqual([]);
    // The attempt record says the worker reported a failure, not that it lost its lease.
    expect(attemptRecord("r1", 1)).toEqual({
      status: "failed",
      output_json: JSON.stringify({ outcome: "retried" }),
      failure_json: JSON.stringify({ errorSignature: "provider_503", errorMessage: "Provider 503" }),
    });

    // The next attempt runs after the backoff and finishes the run: one trial for the run.
    vi.setSystemTime(Date.parse(String(requeued?.["not_before"])));
    expect((yield* claim()).attempts).toBe(2);
    expect((yield* complete({ runId: "r1", attempt: 2, ok: true, costMillicents: 100 })).status).toBe("passed");
    expect(arm()).toEqual({ trials: 1, successes: 1, total_cost_millicents: 300 });
    // Nothing scored it, so passing is all that is known: the whole reward until a score says otherwise.
    expect(reward()).toEqual({ reward_sum: 1 });
    expect(spendOf("r1")).toBe(300);
  }));

  // @spec INV-DISPATCH-011
  it.effect("takes a completion only from the worker that holds the run, for the attempt it holds, and charges none it never had", () => Effect.gen(function* () {
    const { deps, push, claim, complete, row, spendOf } = yield* setup();
    yield* push("r1");
    yield* claim();
    yield* complete({ runId: "r1", attempt: 1, ok: false, retryable: true });
    vi.setSystemTime(Date.parse(String(row("r1")?.["not_before"])));
    expect((yield* claim()).attempts).toBe(2);

    const other = deps.queueAndon.completeWorkerRun("w2", { runId: "r1", attempt: 2, stageId: "publish", durationMs: 10, ok: true });
    expect((yield* Effect.flip(other)).code).toBe("conflict");
    expect((yield* Effect.flip(complete({ runId: "r1", attempt: 1, ok: true }))).code).toBe("conflict");
    for (const attempt of [0, 3]) {
      expect((yield* Effect.flip(complete({ runId: "r1", attempt, ok: true, costMillicents: 50 }))).code).toBe("conflict");
    }
    expect(row("r1")).toMatchObject({ status: "running", cost_millicents: 0 });
    expect(spendOf("r1")).toBe(0);
    expect((yield* complete({ runId: "r1", attempt: 2, ok: true })).status).toBe("passed");
  }));

  it.effect("starts counting identical failures again after a success", () => Effect.gen(function* () {
    const { db, push, claim, complete } = yield* setup();
    const failures = () => db.raw.prepare(`SELECT consecutive_failures AS n FROM queues WHERE id = 'default'`).get()?.["n"];
    for (const [runId, ok, expected] of [["r1", false, 1], ["r2", false, 2], ["r3", true, 0]] as const) {
      yield* push(runId);
      yield* claim();
      yield* complete({ runId, attempt: 1, ok });
      expect(failures(), runId).toBe(expected);
    }
  }));

  // @spec INV-DISPATCH-010
  it.effect("doubles the backoff each attempt and fails the run once the attempt limit is reached", () => Effect.gen(function* () {
    const { push, claim, complete, row } = yield* setup();
    yield* push("r1");
    const delays: Array<number> = [];
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const job = yield* claim();
      expect(job.attempts).toBe(attempt);
      // A different signature each time, so these are not identical failures in a row.
      const out = yield* complete({ runId: "r1", attempt, ok: false, retryable: true, errorSignature: `flaky ${attempt}` });
      const after = row("r1");
      if (attempt < 5) {
        expect(out.status).toBe("queued");
        delays.push(backoffSec(after));
        vi.setSystemTime(Date.parse(String(after?.["not_before"])));
      } else {
        expect(out.status).toBe("failed");
        expect(after).toMatchObject({ status: "failed", leased_by_worker: null, last_error: "flaky 5" });
      }
    }
    expect(delays).toEqual([30, 60, 120, 240]);
  }));

  // @spec INV-DISPATCH-010
  it.effect("fails the run at once when the failure is not retryable or does not say", () => Effect.gen(function* () {
    const { push, claim, complete, row, attemptRecord } = yield* setup();
    yield* push("r-no");
    yield* claim();
    expect((yield* complete({ runId: "r-no", attempt: 1, ok: false, retryable: false, errorMessage: "bad input" })).status).toBe("failed");
    yield* push("r-absent");
    yield* claim();
    expect((yield* complete({ runId: "r-absent", attempt: 1, ok: false, errorMessage: "stage crashed" })).status).toBe("failed");
    expect(row("r-no")).toMatchObject({ status: "failed", last_error: "bad input" });
    expect(row("r-absent")).toMatchObject({ status: "failed", last_error: "stage crashed" });
    expect(attemptRecord("r-absent", 1)).toEqual({
      status: "failed",
      output_json: JSON.stringify({ outcome: "failed" }),
      failure_json: JSON.stringify({ errorMessage: "stage crashed" }),
    });
  }));

  it.effect("counts a failure that will be tried again as well", () => Effect.gen(function* () {
    const { push, claim, complete, db } = yield* setup();
    for (const runId of ["r1", "r2", "r3"]) yield* push(runId);
    for (let failures = 0; failures < 3; failures += 1) {
      const job = yield* claim();
      yield* complete({ runId: job.id, attempt: job.attempts, ok: false, retryable: true, errorSignature: "provider_down" });
    }
    expect(db.raw.prepare(`SELECT consecutive_failures AS n FROM queues WHERE id = 'default'`).get()).toEqual({ n: 3 });
  }));

  // @spec INV-DISPATCH-010
  it.effect("reads max_attempts from [retry]: a limit of one fails a retryable failure at once", () => Effect.gen(function* () {
    const config = { ...defaultFactorifyConfig, retry: { ...defaultFactorifyConfig.retry, maxAttempts: 1 } };
    const { push, claim, complete, row } = yield* setup(config);
    yield* push("r1");
    yield* claim();
    expect((yield* complete({ runId: "r1", attempt: 1, ok: false, retryable: true })).status).toBe("failed");
    expect(row("r1")).toMatchObject({ status: "failed", last_error: "stage_failed" });
  }));
});

describe("completeWorkerRun of a worker that stops", () => {
  // @spec INV-DISPATCH-009
  // @spec INV-WF-010
  it.effect("queues the run at once and counts nothing, also when it had used every other try", () => Effect.gen(function* () {
    const { push, claim, complete, row, attemptRecord, eventsOf, spendOf } = yield* setup();
    yield* push("r1");
    const { maxAttempts } = defaultFactorifyConfig.retry;
    for (let attempt = 1; attempt < maxAttempts; attempt += 1) {
      yield* claim();
      yield* complete({ runId: "r1", attempt, ok: false, retryable: true, errorSignature: `flaky ${attempt}` });
      vi.setSystemTime(Date.parse(String(row("r1")?.["not_before"])));
    }
    const stopped = { ok: false, retryable: true, errorSignature: "worker_shutdown", errorMessage: "The worker was stopped" } as const;
    for (const attempt of [maxAttempts, maxAttempts + 1]) {
      yield* claim();
      expect((yield* complete({ runId: "r1", attempt, ...stopped, costMillicents: 10 })).status).toBe("queued");
      // What failed before is still what its last error says.
      expect(row("r1")).toMatchObject({ status: "queued", not_before: null, last_error: `flaky ${maxAttempts - 1}` });
      expect(attemptRecord("r1", attempt)).toEqual({ status: "cancelled", output_json: '{"outcome":"released"}', failure_json: null });
    }
    expect(eventsOf("r1", "run_transitioned").at(-1)).toMatchObject({ toStatus: "queued", reason: "worker_shutdown", outcome: "released", notBefore: null });
    expect(spendOf("r1")).toBe(20);
    yield* claim();
    expect((yield* complete({ runId: "r1", attempt: maxAttempts + 2, ok: false, retryable: true })).status).toBe("failed");
  }));
});

describe("completeWorkerRun under a cancel request", () => {
  it.effect("ends the run cancelled without counting a bandit trial, a success or a reward, whatever the attempt reports, and keeps its cost", () => Effect.gen(function* () {
    const { db, addArm, push, claim, complete, row } = yield* setup();
    addArm("default");
    const arm = () =>
      db.raw.prepare(`SELECT trials, successes, reward_sum, total_cost_millicents FROM bandit_arms WHERE id = 'default'`).get();
    const cancelWhileRunning = (runId: string) => Effect.gen(function* () {
      yield* push(runId);
      yield* claim();
      yield* requestRunCancel(db.orm, { runId, actor: "operator", reason: "stop", at: new Date().toISOString() });
    });

    yield* cancelWhileRunning("stopped");
    expect(
      (yield* complete({ runId: "stopped", attempt: 1, ok: false, errorSignature: "cancel_requested", costMillicents: 100 })).status,
    ).toBe("cancelled");
    yield* cancelWhileRunning("finished_anyway");
    expect((yield* complete({ runId: "finished_anyway", attempt: 1, ok: true, costMillicents: 50 })).status).toBe("cancelled");
    // A failure that may be retried is not put off for a retry that never comes.
    yield* cancelWhileRunning("busy");
    expect((yield* complete({ runId: "busy", attempt: 1, ok: false, retryable: true })).status).toBe("cancelled");
    expect(row("busy")).toMatchObject({ not_before: null, current_stage: "publish" });

    expect(arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0, total_cost_millicents: 150 });
  }));
});

describe("completeWorkerRun and failures that are not the stage's", () => {
  const withArm = () => Effect.gen(function* () {
    const t = yield* setup();
    t.addArm("default");
    const arm = () => t.db.raw.prepare(`SELECT trials FROM bandit_arms WHERE id = 'default'`).get();
    const queue = () => t.db.raw.prepare(`SELECT status, consecutive_failures FROM queues WHERE id = 'default'`).get();
    return { ...t, arm, queue };
  });

  it.effect("neither slows the queue nor tries the arm when attempts are cut short by a worker restart", () => Effect.gen(function* () {
    const { push, claim, complete, arm, queue } = yield* withArm();
    yield* push("r1");
    for (let stop = 0; stop < 3; stop += 1) {
      const job = yield* claim();
      yield* complete({ runId: job.id, attempt: job.attempts, ok: false, retryable: true, errorSignature: "worker_shutdown", costMillicents: 10 });
    }
    expect(queue()).toEqual({ status: "active", consecutive_failures: 0 });
    expect(arm()).toEqual({ trials: 0 });
  }));

  it.effect("counts repeated spend refusals, which would fail every run in the queue, but blames no arm", () => Effect.gen(function* () {
    const { push, claim, complete, arm, queue } = yield* withArm();
    for (const runId of ["r1", "r2", "r3"]) {
      yield* push(runId);
      yield* claim();
      yield* complete({ runId, attempt: 1, ok: false, errorSignature: "spend_refused:provider-blocked" });
    }
    expect(queue()).toEqual({ status: "active", consecutive_failures: 3 });
    expect(arm()).toEqual({ trials: 0 });
  }));

  it.effect("only notes when the arm was last used after a run that is no trial of it", () => Effect.gen(function* () {
    const { db, push, claim, complete } = yield* withArm();
    const arm = () => db.raw.prepare(`SELECT trials, successes, reward_sum, total_cost_millicents, updated_at FROM bandit_arms WHERE id = 'default'`).get();
    yield* push("r1");
    yield* claim();
    vi.setSystemTime(T0 + 5_000);
    yield* complete({ runId: "r1", attempt: 1, ok: false, retryable: true, errorSignature: "provider_503" });
    expect(arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0, total_cost_millicents: 0, updated_at: new Date(T0 + 5_000).toISOString() });
  }));

  it.effect("leaves the queue's count alone when a completion comes after its lease was lost", () => Effect.gen(function* () {
    const { db, push, claim, complete } = yield* setup();
    const queue = () => db.raw.prepare(`SELECT consecutive_failures, last_failure_sig, updated_at FROM queues WHERE id = 'default'`).get();
    yield* push("r1");
    yield* claim();
    yield* complete({ runId: "r1", attempt: 1, ok: false, errorSignature: "boom" });
    const counted = queue();
    expect(counted).toMatchObject({ consecutive_failures: 1, last_failure_sig: "publish:boom" });

    yield* push("r2");
    yield* claim();
    vi.setSystemTime(T0 + 90_000);
    expect(yield* Effect.flip(complete({ runId: "r2", attempt: 1, ok: false, errorSignature: "boom" }))).toMatchObject({ code: "conflict" });
    expect(yield* Effect.flip(complete({ runId: "r2", attempt: 1, ok: true }))).toMatchObject({ code: "conflict" });
    expect(queue()).toEqual(counted);
  }));

  // @spec INV-DISPATCH-037
  it.effect("never stops a queue: the same failure again and again slows it to one run, until one passes", () => Effect.gen(function* () {
    const { deps, db, push, claim, complete, queue } = yield* withArm();
    const running = () => db.raw.prepare(`SELECT id FROM factory_runs WHERE status = 'running'`).all().map(({ id }) => String(id));
    const next = () => Effect.map(claimRun.run(deps, { workerId: "w1" }), ({ job }) => job);
    const shown = () => Effect.map(listQueues.run(deps, {}), ({ queues }) => queues.map(({ status, limit }) => ({ status, limit })));
    const alerts = () => db.raw.prepare(`SELECT title FROM alerts`).all().length;
    for (const runId of ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9"]) yield* push(runId);
    expect(yield* shown()).toEqual([{ status: "active", limit: 4 }]);

    for (let failures = 1; failures <= 6; failures += 1) {
      const { id } = yield* claim();
      const { andonTriggered } = yield* complete({ runId: id, attempt: 1, ok: false, errorSignature: "signed_out" });
      expect(queue()).toEqual({ status: "active", consecutive_failures: failures });
      // It is said again after as many failures more. A second alert waits until the first is no longer so new.
      expect([andonTriggered, alerts()]).toEqual([failures % 3 === 0, failures < 3 ? 0 : 1]);
    }
    expect(yield* shown()).toEqual([{ status: "active", limit: 1 }]);

    // One goes ahead to see whether it still fails. The others wait for that, and are not lost.
    yield* claim();
    expect(yield* next()).toBeNull();
    const [tried = ""] = running();
    yield* complete({ runId: tried, attempt: 1, ok: true });
    expect(yield* shown()).toEqual([{ status: "active", limit: 4 }]);
    yield* claim();
    yield* claim();
    expect(running()).toHaveLength(2);
  }));

  // @spec INV-DISPATCH-037
  it.effect("raises the alert with the completion that calls for it, or records neither", () => Effect.gen(function* () {
    const { db, events, push, claim, complete, queue, row } = yield* withArm();
    const alerts = () => db.raw.prepare(`SELECT id, title, factory_id, run_id FROM alerts`).all();
    const logged = () => db.raw.prepare(`SELECT run_id, payload_json FROM factory_events WHERE event_type = 'andon_triggered'`).all();
    const fail = (runId: string) => complete({ runId, attempt: 1, ok: false, errorSignature: "signed_out", costMillicents: 10 });
    for (const runId of ["r1", "r2", "r3"]) {
      yield* push(runId);
      yield* claim();
      if (runId !== "r3") yield* fail(runId);
    }

    db.raw.exec(`CREATE TRIGGER no_alerts BEFORE INSERT ON alerts BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(yield* Effect.flip(fail("r3"))).toMatchObject({ code: "db_error" });
    expect(row("r3")).toMatchObject({ status: "running", cost_millicents: 0 });
    expect(queue()).toEqual({ status: "active", consecutive_failures: 2 });
    expect(logged()).toEqual([]);

    db.raw.exec(`DROP TRIGGER no_alerts`);
    expect(yield* fail("r3")).toEqual({ status: "failed", andonTriggered: true });
    expect(queue()).toEqual({ status: "active", consecutive_failures: 3 });
    const [alert, ...more] = alerts();
    expect(more).toEqual([]);
    expect(alert).toMatchObject({ title: 'Queue "default" keeps failing the same way', factory_id: FACTORY, run_id: "r3" });
    expect(logged().map((event) => ({ runId: event["run_id"], payload: parseJson(String(event["payload_json"])) }))).toEqual([
      { runId: "r3", payload: { signature: "publish:signed_out", failures: 3, alertId: alert?.["id"] } },
    ]);
    // Announced once the completion is saved: both the event of the log and the one that pages listen for.
    expect(events.map(({ type }) => type).filter((type) => type.startsWith("andon"))).toEqual(["andon_triggered", "andon.triggered"]);
  }));

  it.effect("leaves a run that is tried again at the step it was claimed at, whatever its worker names", () => Effect.gen(function* () {
    const { push, claim, complete, row } = yield* withArm();
    yield* push("r1");
    yield* claim();
    yield* complete({ runId: "r1", attempt: 1, ok: false, retryable: true, errorSignature: "provider_503" });
    expect(row("r1")).toMatchObject({ status: "queued", current_stage: "" });
  }));
});

describe("runs created from a push or a topic proposal", () => {
  it.effect("carry the pinned arm's id and settings, count as their own root and are at no step yet", () => Effect.gen(function* () {
    const { deps, db, addArm } = yield* setup();
    addArm("arm_1", "bold", { tone: "bold" });
    yield* deps.queueAndon.pushBatch("default", { factoryId: FACTORY, armId: "bold", items: [{ runId: "pushed", title: "p", payloadJson: "{}" }] });
    yield* deps.queueAndon.pushBatch("default", { factoryId: FACTORY, armId: "auto", items: [{ runId: "sampled", title: "s", payloadJson: "{}" }] });
    yield* proposeUniqueTopics(deps, "default", { factoryId: FACTORY, armId: "bold", topics: [{ title: "t", payloadJson: "{}" }] });

    const runs = db.raw.prepare(`SELECT id, arm_id, root_run_id, current_stage, manifest_json FROM factory_runs ORDER BY rowid`).all();
    expect(runs).toHaveLength(3);
    for (const created of runs) {
      expect(created).toMatchObject({ arm_id: "arm_1", root_run_id: created["id"], current_stage: "" });
      expect(parseJson(String(created["manifest_json"]))).toMatchObject({ armId: "arm_1", config: { tone: "bold" } });
    }
  }));

  it.effect("are shared out between the factory's active arms when they name none", () => Effect.gen(function* () {
    const { deps, db, addArm } = yield* setup();
    for (const id of ["bold", "calm"]) addArm(id);
    const titles = Array.from({ length: 6 }, (_, index) => ({ title: `item ${index}`, payloadJson: "{}" }));
    yield* deps.queueAndon.pushBatch("default", { factoryId: FACTORY, items: titles });
    yield* proposeUniqueTopics(deps, "default", { factoryId: FACTORY, topics: [{ title: "a topic", payloadJson: "{}" }] });

    const arms = db.raw.prepare(`SELECT arm_id FROM factory_runs`).all().map((created) => created["arm_id"]);
    expect(arms).toHaveLength(7);
    expect(new Set(arms)).toEqual(new Set(["bold", "calm"]));
  }));
});

// @spec INV-DISPATCH-103
it.effect("has every run of a push on record, and the push itself, by the time it tells of the first", () => Effect.gen(function* () {
  const { db, deps } = yield* setup();
  const created = "SELECT COUNT(*) AS n FROM factory_events WHERE event_type IN ('run_created', 'queue_batch_pushed')";
  const onRecord: Array<SQLOutputValue | undefined> = [];
  deps.bus.subscribe(() => onRecord.push(db.raw.prepare(created).get()?.["n"]));
  yield* deps.queueAndon.pushBatch("default", { factoryId: FACTORY, items: ["a", "b", "c"].map((title) => ({ title, payloadJson: "{}" })) });
  expect(new Set(onRecord)).toEqual(new Set([4]));
}));

it.effect("reads the last runs of the factory once for a push, however many items it holds", () => Effect.gen(function* () {
  const { db, deps, addArm } = yield* setup();
  for (const id of ["bold", "calm", "dry"]) addArm(id);
  const prepare = vi.spyOn(db.raw, "prepare");
  yield* deps.queueAndon.pushBatch("default", { factoryId: FACTORY, items: Array.from({ length: 12 }, (_, n) => ({ title: `item ${n}`, payloadJson: "{}" })) });
  const reads = prepare.mock.calls.filter(([statement]) => statement.startsWith('select "arm_id" from "factory_runs"'));
  prepare.mockRestore();
  expect(reads).toHaveLength(1);
  // Each had its share, so what the push had already given out was counted too.
  expect(db.raw.prepare("SELECT DISTINCT arm_id FROM factory_runs").all()).toHaveLength(3);
}));

describe("the queue of a push or a topic proposal", () => {
  const settings = { kind: "resource", maxConcurrency: 7, spendCapMillicents: 500 } as const;

  it.effect("is made when it is missing, and keeps its settings when it is there", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    yield* deps.dispatch.createOrUpdateQueue({ id: "kept", ...settings });
    const before = yield* deps.dispatch.getQueue("kept");
    vi.setSystemTime(T0 + 5_000);
    for (const queueId of ["kept", "pushed"]) {
      yield* deps.queueAndon.pushBatch(queueId, { factoryId: FACTORY, items: [{ title: `push ${queueId}`, payloadJson: "{}" }] });
    }
    for (const queueId of ["kept", "proposed"]) {
      yield* proposeUniqueTopics(deps, queueId, { factoryId: FACTORY, topics: [{ title: `topic ${queueId}`, payloadJson: "{}" }] });
    }
    expect(yield* deps.dispatch.getQueue("kept")).toEqual(before);
    for (const queueId of ["pushed", "proposed"]) {
      expect(yield* deps.dispatch.getQueue(queueId)).toMatchObject({ kind: "intake", status: "active", cwnd: 1, spend_cap_millicents: null });
    }
    expect(yield* deps.dispatch.getQueue("pushed")).toMatchObject({ max_concurrency: 3 });
  }));

  it.effect("is not made by a push that is refused, for its factory or for a run id that is taken", () => Effect.gen(function* () {
    const { deps, push, runCount } = yield* setup();
    yield* push("r1");
    const pushTo = (factoryId: string, runId?: string) =>
      deps.queueAndon.pushBatch("typo", { factoryId, items: [{ title: "new", payloadJson: "{}" }, { ...(runId ? { runId } : {}), title: "t", payloadJson: "{}" }] });
    expect(yield* Effect.flip(pushTo("no-such-factory"))).toMatchObject({ code: "bad_request" });
    expect(yield* Effect.flip(pushTo(FACTORY, "r1"))).toMatchObject({ code: "conflict" });
    expect(yield* deps.dispatch.getQueue("typo")).toBeUndefined();
    expect(runCount()).toBe(1);
  }));

  it.effect("is not made by a proposal that is refused", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const refused = proposeUniqueTopics(deps, "typo", { factoryId: "no-such-factory", topics: [{ title: "t", payloadJson: "{}" }] });
    expect(yield* Effect.flip(refused)).toMatchObject({ code: "bad_request" });
    expect(yield* deps.dispatch.getQueue("typo")).toBeUndefined();
  }));
});

describe("an input that cannot be read", () => {
  // @spec INV-DUR-056
  it.effect.each(['{"topic":"tea",}', "[1]", '"tea"', "null", "", '{"id":1,"size":1e999}'])("refuses a whole push, and makes nothing, when the input of an item is %s", (payloadJson) => Effect.gen(function* () {
    const { deps, runCount } = yield* setup();
    const push = deps.queueAndon.pushBatch("typo", { factoryId: FACTORY, items: [{ title: "Coffee", payloadJson: "{}" }, { title: "Tea", payloadJson }] });
    expect(yield* Effect.flip(push)).toMatchObject({
      code: "bad_request",
      message: 'Item 2 ("Tea"): payloadJson must be a JSON object that can be read, such as {"topic":"tea"}. Nothing in this batch was queued',
    });
    expect(yield* deps.dispatch.getQueue("typo")).toBeUndefined();
    expect(runCount()).toBe(0);
  }));

  // @spec INV-DUR-056
  it.effect("creates no child run from an input that is not JSON", () => Effect.gen(function* () {
    const { deps, push, runCount } = yield* setup();
    yield* push("parent");
    const spawn = (payloadJson: string) => deps.queueAndon.spawnChildWorkflow("parent", { parentStageId: "a", factoryId: FACTORY, title: "C", payloadJson });
    expect(yield* Effect.flip(spawn('{"scene":1,}'))).toMatchObject({ code: "bad_request", message: "payloadJson must be JSON that can be read" });
    expect(runCount()).toBe(1);
    // A workflow may give a child text or a list as well.
    yield* spawn('"scene 1"');
    expect(runCount()).toBe(2);
  }));
});

describe("completeWorkerRun lease expiry", () => {
  // @spec INV-DISPATCH-011, INV-DISPATCH-055
  it.effect("refuses a completion at lease_expires_at with conflict, leaves the run running and records its spend once", () => Effect.gen(function* () {
    const { push, claim, complete, row, spendOf } = yield* setup();
    yield* push("r1");
    const job = yield* claim();
    expect(job.lease_expires_at).toBe(new Date(T0 + 90_000).toISOString());

    vi.setSystemTime(T0 + 90_000);
    const late = { runId: "r1", attempt: 1, ok: true, costMillicents: 500 } as const;
    expect(yield* Effect.flip(complete(late))).toMatchObject({ code: "conflict" });
    expect(yield* Effect.flip(complete(late))).toMatchObject({ code: "conflict" });
    expect(row("r1")).toMatchObject({ status: "running", leased_by_worker: "w1", cost_millicents: 500 });
    expect(spendOf("r1")).toBe(500);
  }));

  // @spec INV-DISPATCH-011
  it.effect("accepts a completion just before the lease expires", () => Effect.gen(function* () {
    const { push, claim, complete, row } = yield* setup();
    yield* push("r1");
    yield* claim();
    vi.setSystemTime(T0 + 89_999);
    expect((yield* complete({ runId: "r1", attempt: 1, ok: true })).status).toBe("passed");
    expect(row("r1")).toMatchObject({ status: "passed", leased_by_worker: null });
  }));
});

describe("pushBatch with explicit run ids", () => {
  // @spec INV-DISPATCH-022
  it.effect("answers a pushed runId that already exists with the same factory and input as a duplicate and creates nothing", () => Effect.gen(function* () {
    const { deps, push, runCount, eventsOf } = yield* setup();
    yield* push("r1");
    const again = yield* push("r1");
    expect(again).toEqual({ enqueued: [], skippedDuplicates: 1, duplicateRunIds: ["r1"] });
    expect(runCount()).toBe(1);
    expect(eventsOf("r1", "run_created")).toHaveLength(1);

    // A batch that mixes a duplicate with a new id creates only the new one.
    const mixed = yield* deps.queueAndon.pushBatch("default", {
      factoryId: FACTORY,
      items: [
        { runId: "r1", title: "r1", payloadJson: "{}" },
        { runId: "r2", title: "r2", payloadJson: "{}" },
      ],
    });
    expect(mixed).toEqual({ enqueued: ["r2"], skippedDuplicates: 1, duplicateRunIds: ["r1"] });
    expect(runCount()).toBe(2);
  }));

  // @spec INV-DISPATCH-022
  it.effect("refuses the whole batch with conflict naming the id when the existing run has another input or factory", () => Effect.gen(function* () {
    const { db, deps, push, runCount } = yield* setup();
    yield* addFactories(db, "other-factory");
    yield* push("r1");
    const pushItems = (factoryId: string, items: ReadonlyArray<{ readonly runId: string; readonly title: string }>) =>
      Effect.flip(deps.queueAndon.pushBatch("default", { factoryId, items: items.map((item) => ({ ...item, payloadJson: "{}" })) }));

    const otherInput = yield* pushItems(FACTORY, [
      { runId: "fresh", title: "fresh" },
      { runId: "r1", title: "a different title" },
    ]);
    expect(otherInput.code).toBe("conflict");
    expect(otherInput.message).toContain('"r1"');

    const otherFactory = yield* pushItems("other-factory", [{ runId: "r1", title: "r1" }]);
    expect(otherFactory.code).toBe("conflict");
    expect(otherFactory.message).toContain('"r1"');

    // Two items of one batch that name one id with different inputs.
    const clash = yield* pushItems(FACTORY, [
      { runId: "twin", title: "one" },
      { runId: "twin", title: "two" },
    ]);
    expect(clash.code).toBe("conflict");
    expect(clash.message).toContain('"twin"');

    expect(runCount()).toBe(1);
  }));
});

describe("pushing runs for a workspace", () => {
  // @spec INV-DISPATCH-118
  it.effect("puts every run of the push in it, says so when it tells of each, and leaves a push without one in none", () => Effect.gen(function* () {
    const { deps, row, eventsOf } = yield* setup();
    const items = ["a", "b"].map((title) => ({ title, payloadJson: "{}" }));
    const { enqueued: north } = yield* deps.queueAndon.pushBatch("default", { factoryId: FACTORY, workspaceId: "north", items });
    const { accepted } = yield* proposeUniqueTopics(deps, "default", { factoryId: FACTORY, workspaceId: "north", topics: [{ title: "a topic", payloadJson: "{}" }] });
    const topic = accepted[0]?.runId ?? "";
    const { enqueued: [free = ""] } = yield* deps.queueAndon.pushBatch("default", { factoryId: FACTORY, items: [{ title: "c", payloadJson: "{}" }] });
    expect([...north, topic, free].map((runId) => row(runId)?.["workspace_id"])).toEqual(["north", "north", "north", null]);
    expect(eventsOf(north[0] ?? "", "run_created")).toMatchObject([{ workspaceId: "north" }]);
    expect(eventsOf(free, "run_created")[0]).not.toHaveProperty("workspaceId");
  }));

  // @spec INV-DISPATCH-119
  it.effect("takes an input that another workspace has run, or none, for new work, and one of its own for a duplicate", () => Effect.gen(function* () {
    const { deps, runCount } = yield* setup();
    const pushTo = (workspaceId?: string) => deps.queueAndon.pushBatch("default", { factoryId: FACTORY, ...(workspaceId === undefined ? {} : { workspaceId }), items: [{ title: "Rivers", payloadJson: "{}" }] });
    const { enqueued: [free = ""] } = yield* pushTo();
    const { enqueued: [north = ""] } = yield* pushTo("north");
    const { enqueued: [south = ""] } = yield* pushTo("south");
    expect(new Set([free, north, south]).size).toBe(3);
    expect(yield* pushTo("north")).toEqual({ enqueued: [], skippedDuplicates: 1, duplicateRunIds: [north] });
    expect(yield* pushTo()).toEqual({ enqueued: [], skippedDuplicates: 1, duplicateRunIds: [free] });
    const proposeTo = (workspaceId?: string) => proposeUniqueTopics(deps, "default", { factoryId: FACTORY, ...(workspaceId === undefined ? {} : { workspaceId }), topics: [{ title: "Rivers", payloadJson: "{}" }] });
    expect(yield* proposeTo("south")).toMatchObject({ accepted: [], rejected: [{ existingRunId: south }] });
    expect(yield* proposeTo("west")).toMatchObject({ accepted: [{ title: "Rivers" }], rejected: [] });
    expect(runCount()).toBe(4);
  }));

  // @spec INV-DISPATCH-118
  it.effect("refuses a run id that is taken in another workspace, since a run never moves", () => Effect.gen(function* () {
    const { deps, row } = yield* setup();
    const pushAs = (workspaceId?: string) => deps.queueAndon.pushBatch("default", { factoryId: FACTORY, ...(workspaceId === undefined ? {} : { workspaceId }), items: [{ runId: "r1", title: "r1", payloadJson: "{}" }] });
    yield* pushAs("north");
    expect(yield* pushAs("north")).toEqual({ enqueued: [], skippedDuplicates: 1, duplicateRunIds: ["r1"] });
    for (const other of ["south", undefined]) {
      const refusal = yield* Effect.flip(pushAs(other));
      expect([refusal.code, refusal.message.includes('"r1"')], refusal.message).toEqual(["conflict", true]);
    }
    expect(row("r1")?.["workspace_id"]).toBe("north");
  }));

  it("is refused when the name cannot be one of a workspace", () => {
    const decode = Schema.decodeUnknownExit(QueuePushBodySchema);
    const body = (workspaceId: string) => ({ factoryId: FACTORY, workspaceId, items: [{ title: "a", payloadJson: "{}" }] });
    expect(Exit.isSuccess(decode(body("team:42")))).toBe(true);
    expect(Exit.isFailure(decode(body("two words")))).toBe(true);
    expect(Exit.isFailure(decode(body("")))).toBe(true);
  });
});

describe("pushing an input that has already run", () => {
  // @spec INV-DISPATCH-026
  it.effect("queues it again only when every earlier run of it ended without a result", () => Effect.gen(function* () {
    const { db, deps, row, runCount } = yield* setup();
    const pushAgain = () =>
      deps.queueAndon.pushBatch("default", { factoryId: FACTORY, items: [{ title: "Rivers", payloadJson: "{}" }] });
    const end = (runId: string, status: string) => db.raw.prepare(`UPDATE factory_runs SET status = ? WHERE id = ?`).run(status, runId);

    let latest = (yield* pushAgain()).enqueued[0] ?? "";
    for (const status of ["failed", "cancelled", "terminated", "timed_out"]) {
      expect(yield* pushAgain(), `while ${latest} is open`).toMatchObject({ enqueued: [], duplicateRunIds: [latest] });
      end(latest, status);
      const { enqueued, skippedDuplicates } = yield* pushAgain();
      expect(skippedDuplicates, status).toBe(0);
      latest = enqueued[0] ?? "";
      expect(row(latest)).toMatchObject({ status: "queued" });
    }
    expect(runCount()).toBe(5);

    for (const status of ["passed", "rejected"]) {
      end(latest, status);
      expect(yield* pushAgain(), status).toMatchObject({ enqueued: [], duplicateRunIds: [latest] });
    }
  }));

  /** Two arms of the factory, and pushes of one input that name them. */
  const withTwoArms = () => Effect.gen(function* () {
    const test = yield* setup();
    for (const slug of ["bold", "calm"]) test.addArm(`arm_${slug}`, slug);
    const pushRivers = (armId?: string, runId?: string) =>
      test.deps.queueAndon.pushBatch("default", {
        factoryId: FACTORY,
        ...(armId === undefined ? {} : { armId }),
        items: [{ ...(runId === undefined ? {} : { runId }), title: "Rivers", payloadJson: "{}" }],
      });
    return { ...test, pushRivers };
  });

  // @spec INV-DISPATCH-026
  it.effect("queues it once for each arm that a push names, so that what they make can be compared", () => Effect.gen(function* () {
    const { pushRivers, row, runCount } = yield* withTwoArms();
    const [bold = ""] = (yield* pushRivers("bold")).enqueued;
    const [calm = ""] = (yield* pushRivers("calm")).enqueued;
    expect(row(calm)).toMatchObject({ arm_id: "arm_calm", input_sha256: row(bold)?.["input_sha256"] });
    expect(yield* pushRivers("arm_bold")).toEqual({ enqueued: [], skippedDuplicates: 1, duplicateRunIds: [bold] });
    // A push that names none only says what is to be made, and that has been made.
    for (const armId of [undefined, "auto", "default"]) expect(yield* pushRivers(armId), armId).toMatchObject({ enqueued: [], skippedDuplicates: 1 });
    expect(runCount()).toBe(2);
  }));

  // @spec INV-DISPATCH-022
  it.effect("refuses a new runId that differs from another only in case, in a push, in one batch and for a child run", () => Effect.gen(function* () {
    const { db, deps, push, runCount } = yield* setup();
    const items = (...ids: ReadonlyArray<string>) => ({ factoryId: FACTORY, items: ids.map((runId) => ({ runId, title: runId, payloadJson: "{}" })) });
    const twin = { code: "conflict", message: 'Run id "film-1" differs from "Film-1" only in case, and a disk may keep the files of both in one folder. Give it another id' };
    expect(yield* Effect.flip(deps.queueAndon.pushBatch("default", items("other", "Film-1", "film-1")))).toMatchObject(twin);
    expect(runCount()).toBe(0);
    yield* push("Film-1");
    expect(yield* Effect.flip(deps.queueAndon.pushBatch("default", items("other", "film-1")))).toMatchObject(twin);
    yield* push("parent");
    const child = { parentStageId: "a", factoryId: FACTORY, runId: "film-1", title: "C", payloadJson: "{}" };
    expect(yield* Effect.flip(deps.queueAndon.spawnChildWorkflow("parent", child))).toMatchObject(twin);
    expect(runCount()).toBe(2);

    // Two that are there already keep their ids, so each may be pushed again.
    db.raw.prepare(`UPDATE factory_runs SET id = 'FILM-1' WHERE id = 'parent'`).run();
    expect(yield* push("Film-1")).toMatchObject({ duplicateRunIds: ["Film-1"] });
  }));

  // @spec INV-DISPATCH-022
  it.effect("refuses a runId that another arm's run of it has", () => Effect.gen(function* () {
    const { pushRivers, runCount } = yield* withTwoArms();
    yield* pushRivers("bold", "r1");
    expect(yield* Effect.flip(pushRivers("calm", "r1"))).toMatchObject({ code: "conflict" });
    expect(yield* pushRivers("bold", "r1")).toMatchObject({ duplicateRunIds: ["r1"] });
    expect(yield* pushRivers(undefined, "r1")).toMatchObject({ duplicateRunIds: ["r1"] });
    expect(runCount()).toBe(1);
  }));

  // @spec INV-DISPATCH-022
  // @spec INV-DISPATCH-026
  it.effect("skips it under a new runId as well, and names the run that has it", () => Effect.gen(function* () {
    const { pushRivers, row, runCount } = yield* withTwoArms();
    yield* pushRivers("bold", "r1");
    expect(yield* pushRivers(undefined, "r2")).toEqual({ enqueued: [], skippedDuplicates: 1, duplicateRunIds: ["r1"] });
    expect(row("r2")).toBeUndefined();

    // Both arms have it: the push that names one of the two is told of that one.
    yield* pushRivers("calm", "r3");
    expect(yield* pushRivers(undefined, "r3")).toEqual({ enqueued: [], skippedDuplicates: 1, duplicateRunIds: ["r3"] });
    expect(runCount()).toBe(2);
  }));

  // @spec INV-DISPATCH-022
  it.effect("still answers a named run that failed as a duplicate, since its id is taken", () => Effect.gen(function* () {
    const { db, push, runCount } = yield* setup();
    yield* push("r1");
    db.raw.prepare(`UPDATE factory_runs SET status = 'failed' WHERE id = 'r1'`).run();
    expect(yield* push("r1")).toEqual({ enqueued: [], skippedDuplicates: 1, duplicateRunIds: ["r1"] });
    expect(runCount()).toBe(1);
  }));
});

describe("a topic both proposed and pushed", () => {
  it.effect("is queued once, whichever way it arrives first, in any case or spacing", () => Effect.gen(function* () {
    const { deps, runCount } = yield* setup();
    const push = (title: string) =>
      deps.queueAndon.pushBatch("default", { factoryId: FACTORY, items: [{ title, payloadJson: "{}" }] });
    const propose = (title: string) =>
      proposeUniqueTopics(deps, "default", { factoryId: FACTORY, topics: [{ title, payloadJson: "{}" }] });

    yield* propose("Why Rivers Bend");
    expect((yield* push(" why rivers bend")).skippedDuplicates).toBe(1);
    yield* push("How Tides Work");
    expect((yield* propose("how tides work")).rejected).toHaveLength(1);
    expect(runCount()).toBe(2);
  }));
});

describe("proposed topics", () => {
  it.effect("are known by their title in any case, also beyond plain ASCII, whatever comes with it", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const propose = (title: string, payloadJson: string) => proposeUniqueTopics(deps, "default", { factoryId: FACTORY, topics: [{ title, payloadJson }] });
    const first = yield* propose("École", "{}");
    expect(yield* propose("école", '{"tone":"dry"}')).toEqual({
      accepted: [],
      rejected: [{ title: "école", reason: "duplicate_existing", existingRunId: first.accepted[0]?.runId }],
    });
  }));

  it.effect("leave no queue behind when they are refused", () => Effect.gen(function* () {
    const { deps, db } = yield* setup();
    const queues = () => db.raw.prepare(`SELECT id FROM queues ORDER BY id`).all();
    const before = queues();
    expect(yield* Effect.flip(proposeUniqueTopics(deps, "typo", { factoryId: "nobody", topics: [{ title: "t", payloadJson: "{}" }] }))).toMatchObject({ code: "bad_request" });
    expect(queues()).toEqual(before);
  }));
});

describe("pushBatch execution timeout", () => {
  // @spec INV-DUR-010
  it.effect("stores an opt-in executionTimeoutSec on every pushed run and leaves runs pushed without one unbounded", () => Effect.gen(function* () {
    const { deps, push, row } = yield* setup();
    yield* deps.queueAndon.pushBatch("default", {
      factoryId: FACTORY,
      executionTimeoutSec: 3600,
      items: [
        { runId: "bounded_a", title: "a", payloadJson: "{}" },
        { runId: "bounded_b", title: "b", payloadJson: "{}" },
      ],
    });
    yield* push("unbounded");

    expect(row("bounded_a")?.["execution_timeout_sec"]).toBe(3600);
    expect(row("bounded_b")?.["execution_timeout_sec"]).toBe(3600);
    expect(row("unbounded")?.["execution_timeout_sec"]).toBeNull();
  }));

  // @spec INV-DUR-010
  it("rejects a zero, negative or fractional executionTimeoutSec at the boundary", () => {
    const decode = (executionTimeoutSec: number) =>
      Exit.isSuccess(Schema.decodeUnknownExit(QueuePushBodySchema)({ factoryId: FACTORY, executionTimeoutSec, items: [] }));
    expect(decode(1)).toBe(true);
    expect(decode(0)).toBe(false);
    expect(decode(-5)).toBe(false);
    expect(decode(1.5)).toBe(false);
  });
});
