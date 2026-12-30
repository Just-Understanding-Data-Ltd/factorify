import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Record } from "effect";
import { insertRuns } from "@domains/factory-runs/testing";
import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import { closeWithTest, tempDir } from "@factorify/testing/testing";
import { controlPlaneCatalog, pathParameters } from "./catalog";
import type { SqliteDb } from "./platform/db/sqlite";
import type { ControlPlaneDeps } from "./platform/use-case";
import { answerComparison, openComparison } from "./features/comparisons/use-cases";
import { addBenchmarkCase, createBenchmark, createWebhook, startProviderOAuth, testWebhook } from "./use-cases";
import { getWorkflowView, saveWorkflowView } from "./features/factories/use-cases";
import { createOutboundWebhook } from "./features/outbound-webhooks/use-cases";
import { addFactories } from "./workflows/run-workflow/testing";
import { addQueue, everyRow, execute, openUseCaseTestDeps } from "./platform/testing";

// INV-DISPATCH-023: a GET reads. Every catalog entry served with GET runs against a database seeded
// through the write use cases, and no table may change.

/** The rows of each table as text, in rowid order. */
const snapshot = (db: SqliteDb): Readonly<Record<string, string>> => Record.map(everyRow(db), (rows) => JSON.stringify(rows));

/** The tables whose snapshot differs. */
const changedTables = (before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((table) => before[table] !== after[table]);

/** Run a write use case for seeding; it must succeed. */
const seed = (deps: ControlPlaneDeps, id: string, raw: object) => Effect.asVoid(execute(deps, id, raw));

const getEntries = controlPlaneCatalog.filter((entry) => entry.http.method === "GET");

/** The path parameters of a GET entry, filled from `ids`. */
const pathInput = (path: string, ids: Readonly<Record<string, string>>): Readonly<Record<string, string>> =>
  Object.fromEntries(pathParameters(path).map((name) => [name, ids[name] ?? `missing-${name}`]));

/** What a GET cannot do without in its query. */
const QUERIES: Readonly<Record<string, object>> = {
  "analytics.outcomes": { from: "2026-11-30", to: "2026-12-01", timeZone: "Europe/London", compareFrom: "2026-11-28", compareTo: "2026-11-29" },
  "analytics.throughput": { from: "2026-11-30", to: "2026-12-01", timeZone: "Europe/London", compareFrom: "2026-11-28", compareTo: "2026-11-29" },
  "analytics.diagnostics": { from: "2026-11-30", to: "2026-12-01", timeZone: "Europe/London", compareFrom: "2026-11-28", compareTo: "2026-11-29" },
};

/** Run every GET entry, each against its own before/after snapshot. */
const runEveryGet = (deps: ControlPlaneDeps, ids: Readonly<Record<string, string>>) => Effect.gen(function* () {
  const results: Array<{ readonly id: string; readonly changed: ReadonlyArray<string>; readonly outcome: string }> = [];
  for (const entry of getEntries) {
    const before = snapshot(deps.db);
    const exit = yield* Effect.exit(execute(deps, entry.id, { ...QUERIES[entry.id], ...pathInput(entry.http.path, ids) }));
    const failure = Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined;
    const outcome = Exit.isSuccess(exit) ? "ok" : failure?._tag === "Fail" ? failure.error.code : "defect";
    results.push({ id: entry.id, changed: changedTables(before, snapshot(deps.db)), outcome });
  }
  return results;
});

/** What the server does at boot before it serves anything. */
const boot = (deps: ControlPlaneDeps) =>
  addQueue(deps, "default", 4);

const BASE_IDS = {
  factoryId: "f-read",
  runId: "run-read",
  scheduleId: "sch-read",
  sessionId: "sess-read",
  providerId: "claude",
  workspaceId: "ws-read",
};
const REF = { system: "cms", kind: "article", externalId: "ext-read" };

/**
 * Seed every area through its write use cases (factories, rubrics, approval gates and alerts have
 * none, so they are inserted); returns the ids of the records the GETs read.
 */
const seedDatabase = (deps: ControlPlaneDeps, db: SqliteDb) => Effect.gen(function* () {
  const IDS = BASE_IDS;
  db.raw
    .prepare(`INSERT INTO rubrics (id, name, version, pass_threshold, criteria_json, updated_at) VALUES ('rb', 'R', '1', 85, '[]', '2026-12-01T00:00:00Z')`)
    .run();
  yield* addFactories(db, IDS.factoryId);
  yield* seed(deps, "workers.register", { workerId: "w-read", hostSlug: "studio", name: "Reader", capabilities: [], workflows: ["article@1"], caller: "worker" });
  yield* seed(deps, "queues.push", {
    queueId: "default",
    factoryId: IDS.factoryId,
    items: [
      { runId: IDS.runId, title: "Read run", payloadJson: "{}" },
      { runId: "run-read-2", title: "Second run", payloadJson: "{}" },
    ],
  });
  yield* seed(deps, "workers.heartbeat", { workerId: "w-read", inFlight: 0, caller: "worker" });
  yield* seed(deps, "workers.claim", { workerId: "w-read", caller: "worker" });
  yield* seed(deps, "sessions.upsert", {
    sessionId: IDS.sessionId,
    runId: IDS.runId,
    stageId: "script",
    protocol: "acp",
    providerId: "claude",
    nativeSessionId: "native-1",
  });
  yield* seed(deps, "runs.recordMetric", { runId: IDS.runId, metricKey: "views", value: 3, unit: "count", source: "manual" });
  yield* seed(deps, "refs.record", { runId: IDS.runId, ...REF, publishedAt: "2026-12-01T00:00:00Z" });
  yield* seed(deps, "transcripts.recordMessage", {
    runId: IDS.runId,
    sessionId: IDS.sessionId,
    stageId: "script",
    role: "assistant",
    contentText: "Hello",
  });
  yield* seed(deps, "transcripts.recordStreamItem", {
    runId: IDS.runId,
    sessionId: IDS.sessionId,
    stageId: "script",
    itemType: "reasoning",
    detailText: "Thinking",
  });
  yield* seed(deps, "signals.send", { runId: IDS.runId, signalName: "go", stageId: "script" });
  yield* seed(deps, "enrichments.upsert", { runId: IDS.runId, enricherId: "probe", tags: ["a"] });
  yield* seed(deps, "annotations.create", { runId: IDS.runId, factoryId: IDS.factoryId, verdict: "note", reviewer: "operator", data: { likeness: 7 } });
  yield* seed(deps, "bandits.createArm", { factoryId: IDS.factoryId, slug: "arm-b", configJson: "{}" });
  yield* seed(deps, "serviceAccounts.create", { name: "ci", role: "operator" });
  yield* seed(deps, "schedules.create", {
    id: IDS.scheduleId,
    name: "Read schedule",
    factoryId: IDS.factoryId,
    cronExpr: "0 9 * * *",
  });
  yield* seed(deps, "schedules.trigger", { scheduleId: IDS.scheduleId });
  const held = { workerId: "w-read", runId: IDS.runId, attempt: 1 };
  yield* seed(deps, "workers.startStep", { ...held, name: "script", kind: "eval" });
  yield* seed(deps, "workers.finishStep", {
    ...held,
    name: "script",
    kind: "eval",
    outcome: { ok: true, value: "text" },
    score: 90,
    durationMs: 1200,
    costMillicents: 40,
    providerId: "claude",
    usage: [{ providerId: "claude", authMode: "oauth", ok: true, durationMs: 900 }],
    artifact: { uri: "file:///tmp/read.mp4", sha256: "abc", mimeType: "video/mp4", bytes: 10 },
    sessionId: IDS.sessionId,
  });
  yield* seed(deps, "workers.finishRun", { ...held, outcome: { ok: true, value: null } });
  db.raw
    .prepare(
      `INSERT INTO approval_gates (id, run_id, factory_id, gate_id, mode, status, deferred_token, created_at)
       VALUES ('apr-read', 'run-read-2', ?, 'review', 'needs_human_approve', 'pending', 'deferred:run-read-2', '2026-12-01T00:00:00Z')`,
    )
    .run(IDS.factoryId);
  db.raw.prepare(`UPDATE factory_runs SET status = 'waiting-human-review' WHERE id = 'run-read-2'`).run();
  const { comparisonId } = yield* openComparison.run(deps, { runId: IDS.runId, withRunId: "run-read-2" });
  yield* answerComparison.run(deps, { comparisonId, better: "a", reviewer: "operator" });
  db.raw
    .prepare(
      `INSERT INTO alerts (id, dedupe_key, kind, severity, title, detail, from_address, created_at)
       VALUES ('alert-read', 'k', 'andon', 'warning', 'Andon', 'Three failures', 'a@b.c', '2026-12-01T00:00:00Z')`,
    )
    .run();
  db.raw
    .prepare(
      `INSERT INTO workflow_journal (id, run_id, activity_name, idempotency_key, status, wake_at, created_at, updated_at)
       VALUES ('j-read', 'run-read-2', 'sleep', 'run-read-2:sleep', 'sleeping', '2099-01-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    )
    .run();
  // Tables no use case writes today still get a row, so a GET that touched them would show.
  db.raw.exec(`
    INSERT INTO agents (id, protocol, account_email, host_slug, default_model, updated_at)
      VALUES ('agent-read', 'acp', 'a@b.c', 'studio', 'auto', '2026-12-01T00:00:00Z');
    INSERT INTO agent_threads (id, session_id, turn_index, event_tag, payload_json, created_at)
      VALUES ('thread-read', 'sess-read', 0, 'turn', '{}', '2026-12-01T00:00:00Z');
    INSERT INTO eval_results (id, run_id, rubric_id, rubric_version, overall_score, passed, judge_model, created_at)
      VALUES ('eval-read', 'run-read', 'rb', '1', 90, 1, 'judge', '2026-12-01T00:00:00Z');
    INSERT INTO provider_quotas (provider_id, weekly_remaining_pct, weekly_reset_at, updated_at)
      VALUES ('claude', 50, '2026-12-08T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO supervisors (factory_id, first_seen_at, next_look_at, updated_at)
      VALUES ('f-read', '2026-12-01T00:00:00Z', '2026-12-01T00:30:00Z', '2026-12-01T00:00:00Z');
  `);
  yield* seed(deps, "factories.stop", { factoryId: IDS.factoryId, reason: "The captions are cut off" });
  yield* seed(deps, "factories.saveReviewSettings", { factoryId: IDS.factoryId, quickTags: ["hands"], autoPlay: true, autoAdvance: true });
  const { config: workflowView } = yield* getWorkflowView.run(deps, { factoryId: IDS.factoryId });
  yield* saveWorkflowView.run(deps, { ...workflowView, factoryId: IDS.factoryId });
  const { suite } = yield* createBenchmark.run(deps, { name: "Read suite", factoryId: IDS.factoryId });
  yield* addBenchmarkCase.run(deps, { suiteId: suite.id, runId: IDS.runId });
  yield* seed(deps, "benchmarks.replay", { suiteId: suite.id });
  const { trigger } = yield* createWebhook.run(deps, { name: "Read hook", factoryId: IDS.factoryId });
  yield* testWebhook.run(deps, { triggerId: trigger.id, rawBody: "{\"a\":1}" });
  const { webhook } = yield* createOutboundWebhook.run(deps, { name: "Read receiver", url: "https://example.com/hooks/factorify", events: ["run.completed"] });
  yield* seed(deps, "outboundWebhooks.ping", { webhookId: webhook.id });
  yield* seed(deps, "workspaces.setBudget", { workspaceId: IDS.workspaceId, monthlyUsdCap: 25, maxConcurrentRuns: 2 });
  const { flow } = yield* startProviderOAuth.run(deps, { providerId: IDS.providerId });
  // A sign-in nobody finished, long ago: reading it must not expire it.
  db.raw
    .prepare(`UPDATE provider_oauth_flows SET created_at = '2026-01-01T00:00:00Z', updated_at = '2026-01-01T00:00:00Z'`)
    .run();
  const proposalId = "run_gepa_read";
  const payload = { targetFactoryId: IDS.factoryId, parentArmId: "arm-read", agent: "writer", instructions: "", keep: [], traces: [], goodExamples: [], proposer: { instanceId: "claude" } };
  insertRuns(db.orm, { id: proposalId, factory_id: PROPOSAL_FACTORY_ID, manifest_json: JSON.stringify({ payload }) });
  return { ...IDS, ...REF, comparisonId, proposalId, suiteId: suite.id, triggerId: trigger.id, webhookId: webhook.id, flowId: flow.flowId };
});

describe("GET use cases are read-only", () => {
  // @spec INV-DISPATCH-023
  it.effect("changes no table when every GET runs against a freshly booted database", () => Effect.gen(function* () {
    const { deps } = yield* openUseCaseTestDeps();
    yield* boot(deps);

    const results = yield* runEveryGet(deps, BASE_IDS);

    expect(results.filter((r) => r.changed.length > 0)).toEqual([]);
  }));

  // @spec INV-DISPATCH-023
  it.effect("changes no table when every GET runs against a seeded database", () => Effect.gen(function* () {
    const { db, deps } = yield* openUseCaseTestDeps();
    yield* boot(deps);
    const ids = yield* seedDatabase(deps, db);
    const emptyTables = Object.entries(snapshot(db)).filter(([, rows]) => rows === "[]");
    expect(emptyTables).toEqual([]);

    const results = yield* runEveryGet(deps, ids);

    expect(results.filter((r) => r.changed.length > 0)).toEqual([]);
    expect(results.filter((r) => r.outcome !== "ok").map((r) => `${r.id}: ${r.outcome}`)).toEqual([]);
    expect(results).toHaveLength(getEntries.length);
  }));

  // @spec INV-DISPATCH-023
  it.effect("answers every GET while another connection is writing", () => Effect.gen(function* () {
    const folder = tempDir();
    const dbPath = join(folder, "factorify.sqlite");
    const { db, deps } = yield* openUseCaseTestDeps(undefined, { dbPath });
    yield* boot(deps);
    const ids = yield* seedDatabase(deps, db);
    db.raw.exec("PRAGMA busy_timeout = 0");
    const writer = closeWithTest(new DatabaseSync(dbPath));
    writer.exec("BEGIN IMMEDIATE");

    const results = yield* runEveryGet(deps, ids);

    expect(results.filter((r) => r.outcome !== "ok").map((r) => `${r.id}: ${r.outcome}`)).toEqual([]);
  }));
});
