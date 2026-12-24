import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { findRunSession, insertAgentMessage, openRunSession } from "@domains/agents";
import { signWebhookPayload } from "@domains/factories";
import { finishEntry, startEntry } from "@domains/factory-runs";
import { WorkflowRefSchema } from "@factorify/sdk/protocol";
import { registerVerticalPlugin } from "./plugins";
import { addFactories, ARTICLE, factory } from "./run-workflow/testing";
import { proposeTopics } from "../features/queues/use-cases";
import { resumeRun, spawnChildRun } from "../features/runs/use-cases";
import { createSchedule, triggerSchedule } from "../features/schedules/use-cases";
import { failureCode, openUseCaseTestDeps } from "../platform/testing";
import { createWebhook, ingestWebhook } from "../features/webhooks/use-cases";
import type { SqliteDb } from "../platform/db/sqlite";

const setup = async () => {
  const testDb = await Effect.runPromise(openUseCaseTestDeps());
  await Effect.runPromise(addFactories(testDb.db, "fac"));
  await Effect.runPromise(
    testDb.deps.queueAndon.pushBatch("default", {
      factoryId: "fac",
      items: [{ runId: "run_a", title: "A", payloadJson: "{}" }],
    }),
  );
  return testDb;
};

const AT = "2026-12-21T09:00:00.000Z";

/** Journal one finished step for each name, in order. */
const journal = (db: SqliteDb, runId: string, names: ReadonlyArray<string>) => {
  for (const name of names) {
    finishEntry(db.orm, startEntry(db.orm, { runId, name, kind: "step", attempt: 1, workerId: "w1", at: AT }), { outcome: { ok: true, value: 1 }, at: AT });
  }
};

const setRun = (db: SqliteDb, runId: string, status: string, stage: string) =>
  db.raw.prepare(`UPDATE factory_runs SET status = ?, current_stage = ? WHERE id = ?`).run(status, stage, runId);

const TABLES = [
  "factory_runs",
  "workflow_journal",
  "factory_events",
  "agent_sessions",
  "agent_messages",
  "run_activities",
  "approval_gates",
  "workflow_signals",
  "queues",
] as const;

/** Every row a resume could touch, to prove a refused resume wrote nothing. */
const snapshot = (db: SqliteDb) =>
  TABLES.map((table) => ({ table, rows: db.raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() }));

const journalKeys = (db: SqliteDb, runId: string) =>
  db.raw
    .prepare(
      `SELECT idempotency_key FROM workflow_journal
       WHERE run_id = ? AND status NOT IN ('invalidated', 'retired') ORDER BY idempotency_key`,
    )
    .all(runId)
    .map((row) => String(row["idempotency_key"]));

const ResetEvent = Schema.Struct({
  event_type: Schema.String,
  actor: Schema.String,
  stage_id: Schema.NullOr(Schema.String),
  payload_json: Schema.fromJsonString(
    Schema.Struct({
      fromStatus: Schema.String,
      toStatus: Schema.String,
      kind: Schema.String,
      attempt: Schema.Number,
      fromStage: Schema.String,
      toStage: Schema.String,
      mode: Schema.String,
      actor: Schema.String,
      invalidatedJournalKeys: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
  ),
});
const resetEvents = (db: SqliteDb, runId: string) =>
  Schema.decodeUnknownSync(Schema.Array(ResetEvent))(
    db.raw
      .prepare(
        `SELECT event_type, actor, stage_id, payload_json FROM factory_events WHERE run_id = ? AND event_type = 'run_reset' ORDER BY rowid`,
      )
      .all(runId),
  );

const runState = (db: SqliteDb, runId: string) =>
  Schema.decodeUnknownSync(
    Schema.Struct({ status: Schema.String, current_stage: Schema.String, priority: Schema.String, manifest_json: Schema.String }),
  )(db.raw.prepare(`SELECT status, current_stage, priority, manifest_json FROM factory_runs WHERE id = ?`).get(runId));

describe("resume from a step", () => {
  // @spec INV-DISPATCH-027
  it("leaves a paused queue paused and the run in it, also when another queue is active", async () => {
    const { db, deps } = await setup();
    await Effect.runPromise(
      deps.queueAndon.pushBatch("other", { factoryId: "fac", items: [{ runId: "run_b", title: "B", payloadJson: "{}" }] }),
    );
    journal(db, "run_a", ["draft"]);
    setRun(db, "run_a", "failed", "draft");
    for (const status of ["paused", "draining"]) {
      db.raw.prepare(`UPDATE queues SET status = ?, consecutive_failures = 3 WHERE id = 'default'`).run(status);

      const out = await Effect.runPromise(resumeRun.run(deps, { runId: "run_a", fromStage: "draft" }));

      expect(out).toMatchObject({ ok: true, status: "queued" });
      expect(db.raw.prepare(`SELECT queue_id, status FROM factory_runs WHERE id = 'run_a'`).get()).toEqual({
        queue_id: "default",
        status: "queued",
      });
      expect(db.raw.prepare(`SELECT status, consecutive_failures FROM queues WHERE id = 'default'`).get()).toEqual({
        status,
        consecutive_failures: 3,
      });
    }
  });

  // @spec INV-DUR-005
  it("refuses a step the run never had with bad_request and writes nothing", async () => {
    const { db, deps } = await setup();
    journal(db, "run_a", ["script", "draft"]);
    setRun(db, "run_a", "failed", "draft");
    const before = snapshot(db);
    const refused = await Effect.runPromise(
      failureCode(resumeRun.run(deps, { runId: "run_a", fromStage: "nope", prompt: "try again", mode: "fork" })),
    );
    expect(refused).toBe("bad_request");
    expect(snapshot(db)).toEqual(before);
  });

  it("starts a forked session with the provider of the session before it, when the request names none or an empty one", async () => {
    const { db, deps } = await setup();
    journal(db, "run_a", ["draft"]);
    setRun(db, "run_a", "failed", "draft");
    openRunSession(db.orm, {
      sessionId: "ses_1",
      runId: "run_a",
      stageId: "draft",
      protocol: "codex-app-server",
      providerId: "codex",
      nativeSessionId: "",
      parentSessionId: null,
      forkedFromTurn: null,
      at: AT,
    });
    const forked = await Effect.runPromise(
      resumeRun.run(deps, { runId: "run_a", fromStage: "draft", mode: "fork", prompt: "again", note: "", providerId: "", sessionId: "ses_1" }),
    );
    expect(findRunSession(db.orm, "run_a", forked.sessionId ?? "")).toMatchObject({ provider_id: "codex", parent_session_id: "ses_1" });
  });

  describe("in a copy of a conversation", () => {
    /** A run whose step talked with a Codex account of its own: what was said at each turn is its number. */
    const talked = async () => {
      const { db, deps } = await setup();
      journal(db, "run_a", ["draft"]);
      setRun(db, "run_a", "failed", "draft");
      openRunSession(db.orm, { sessionId: "ses_1", runId: "run_a", stageId: "draft", protocol: "codex-app-server", providerId: "codex-work", nativeSessionId: "", at: AT });
      const say = (sessionId: string, turns: ReadonlyArray<number>) => {
        for (const turn of turns) {
          insertAgentMessage(db.orm, { id: `${sessionId}-${turn}`, session_id: sessionId, run_id: "run_a", stage_id: "draft", turn_index: turn, role: turn % 2 === 0 ? "user" : "assistant", content_text: String(turn), created_at: AT });
        }
      };
      say("ses_1", [0, 1, 2, 3, 4, 5]);
      const copy = async (from: Omit<Parameters<typeof resumeRun.run>[1], "runId" | "mode">) => {
        const { sessionId } = await Effect.runPromise(resumeRun.run(deps, { runId: "run_a", mode: "fork", prompt: "mine", ...from }));
        setRun(db, "run_a", "failed", "draft");
        const id = sessionId ?? "";
        const messages = await Effect.runPromise(deps.agentTranscripts.listMessages("run_a", { sessionId: id }));
        return { id, session: findRunSession(db.orm, "run_a", id), said: messages.map(({ content_text }) => content_text) };
      };
      return { say, copy };
    };

    // @spec INV-WF-136
    it("gives another agent an account of its own, and not the one of the agent before it", async () => {
      const { copy } = await talked();
      expect((await copy({ sessionId: "ses_1", protocol: "claude-agent-rpc" })).session).toMatchObject({ protocol: "claude-agent-rpc", provider_id: "agent-bridge" });
      expect((await copy({ sessionId: "ses_1", protocol: "claude-agent-rpc", providerId: "claude-work" })).session).toMatchObject({ provider_id: "claude-work" });
      expect((await copy({ sessionId: "ses_1", protocol: "codex-app-server" })).session).toMatchObject({ provider_id: "codex-work" });
    });

    // @spec INV-WF-136
    it("keeps nothing that was said after the turn it was made at, also when that is one from before a copy was made", async () => {
      const { say, copy } = await talked();
      const first = await copy({ sessionId: "ses_1", forkFromTurn: 3 });
      expect(first.said).toEqual(["0", "1", "2", "3", "mine"]);
      say(first.id, [5]);
      expect((await copy({ sessionId: first.id })).said).toEqual(["0", "1", "2", "3", "mine", "5", "mine"]);
      const early = await copy({ sessionId: first.id, forkFromTurn: 1 });
      expect(early.said).toEqual(["0", "1", "mine"]);
      expect(early.session).toMatchObject({ parent_session_id: "ses_1", forked_from_turn: 1 });
    });
  });

  // @spec INV-DUR-005
  it("records run_reset with the previous status and step, target, mode, actor and forgotten journal keys", async () => {
    const { db, deps, events } = await setup();
    journal(db, "run_a", ["script", "draft", "render", "publish"]);
    setRun(db, "run_a", "passed", "publish");

    const out = await Effect.runPromise(resumeRun.run(deps, { runId: "run_a", fromStage: "draft" }));
    expect(out).toMatchObject({ ok: true, status: "queued", fromStage: "draft" });
    expect(out).not.toHaveProperty("resetEvent");
    expect(runState(db, "run_a")).toMatchObject({ status: "queued", current_stage: "draft", priority: "high" });
    expect(journalKeys(db, "run_a")).toEqual(["step:run_a:script"]);
    const [reset, ...others] = resetEvents(db, "run_a");
    expect(others).toEqual([]);
    expect(reset).toEqual({
      event_type: "run_reset",
      actor: "operator",
      stage_id: "draft",
      payload_json: {
        fromStatus: "passed",
        toStatus: "queued",
        kind: "reset",
        attempt: 0,
        fromStage: "publish",
        toStage: "draft",
        mode: "resume",
        actor: "operator",
        invalidatedJournalKeys: ["step:run_a:draft", "step:run_a:render", "step:run_a:publish"],
      },
    });
    // The committed event is announced to live subscribers too.
    expect(events.filter((event) => event.type === "run_reset")).toHaveLength(1);
  });

  // @spec INV-DUR-005
  it("forgets only the named step when downstream invalidation is off", async () => {
    const { db, deps } = await setup();
    journal(db, "run_a", ["render", "publish"]);
    setRun(db, "run_a", "passed", "publish");
    await Effect.runPromise(resumeRun.run(deps, { runId: "run_a", fromStage: "render", invalidateDownstream: false }));
    expect(journalKeys(db, "run_a")).toEqual(["step:run_a:publish"]);
    expect(resetEvents(db, "run_a").map((event) => event.payload_json.invalidatedJournalKeys)).toEqual([["step:run_a:render"]]);
  });

  // @spec INV-DUR-005
  it("rolls the reset, its event and the forgotten journal back together when the resume transaction fails", async () => {
    const { db, deps } = await setup();
    journal(db, "run_a", ["render"]);
    setRun(db, "run_a", "failed", "render");
    db.raw.exec(
      `CREATE TRIGGER refuse_messages BEFORE INSERT ON agent_messages BEGIN SELECT RAISE(ABORT, 'messages down'); END`,
    );
    const before = snapshot(db);
    expect(await Effect.runPromise(failureCode(resumeRun.run(deps, { runId: "run_a", fromStage: "render", prompt: "Shorter" })))).toBe("db_error");
    expect(snapshot(db)).toEqual(before);
  });

  // @spec INV-DUR-005
  it("refuses to reset a running run with conflict and writes nothing", async () => {
    const { db, deps } = await setup();
    setRun(db, "run_a", "running", "draft");
    const before = snapshot(db);
    expect(await Effect.runPromise(failureCode(resumeRun.run(deps, { runId: "run_a", fromStage: "draft" })))).toBe("conflict");
    expect(snapshot(db)).toEqual(before);
  });
});

const Pin = Schema.fromJsonString(Schema.Struct({ factoryVersion: Schema.String, workflow: WorkflowRefSchema }));

describe("run creation pins the factory definition", () => {
  // @spec INV-DUR-006
  it("pins every created run (push, child, topics, schedule, webhook), and a resume keeps the pin after the factory changes", async () => {
    const { db, deps } = await setup();
    await Effect.runPromise(
      spawnChildRun.run(deps, {
        parentRunId: "run_a",
        parentStageId: "draft",
        factoryId: "fac",
        runId: "run_child",
        title: "Child",
        payloadJson: "{}",
      }),
    );
    const topics = await Effect.runPromise(
      proposeTopics.run(deps, { queueId: "default", factoryId: "fac", topics: [{ title: "Topic", payloadJson: "{}" }] }),
    );
    const { schedule } = await Effect.runPromise(
      createSchedule.run(deps, { name: "Nightly", factoryId: "fac", cronExpr: "0 3 * * *" }),
    );
    const triggered = await Effect.runPromise(triggerSchedule.run(deps, { scheduleId: schedule.id }));
    const { trigger, signingSecretOnce } = await Effect.runPromise(
      createWebhook.run(deps, { name: "Hook", factoryId: "fac" }),
    );
    const rawBody = JSON.stringify({ title: "From the CMS" });
    await Effect.runPromise(
      ingestWebhook.run(deps, {
        triggerId: trigger.id,
        rawBody,
        headers: { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce), "x-delivery-id": "d-1" },
      }),
    );
    const webhookRunIds = db.raw
      .prepare(`SELECT id FROM factory_runs WHERE id LIKE 'whrun%'`)
      .all()
      .map((row) => String(row["id"]));

    const created = [
      "run_a",
      "run_child",
      ...topics.accepted.map((accepted) => accepted.runId),
      ...triggered.createdRunIds,
      ...webhookRunIds,
    ];
    expect(created).toHaveLength(5);
    const pinOf = (runId: string) => Schema.decodeUnknownSync(Pin)(runState(db, runId).manifest_json);
    const pin = { factoryVersion: "1.0.0", workflow: ARTICLE };
    for (const runId of created) expect(pinOf(runId), runId).toMatchObject(pin);

    const next = factory("fac", { version: "2.0.0", workflow: { name: "article", version: 2 } });
    await Effect.runPromise(registerVerticalPlugin(db, { id: "test", name: "Test", version: "2", rubrics: [], arms: [], factories: [next] }));
    for (const runId of created) {
      journal(db, runId, ["render"]);
      setRun(db, runId, "failed", "render");
      expect(await Effect.runPromise(failureCode(resumeRun.run(deps, { runId, fromStage: "render" }))), runId).toBe("succeeded");
      expect(pinOf(runId), runId).toMatchObject(pin);
    }
  });
});
