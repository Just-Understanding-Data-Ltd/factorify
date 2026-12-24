import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { openTestDb } from "@factorify/testing/testing";
import { factoryRuns } from "@domains/factory-runs/schema";
import { insertRuns } from "@domains/factory-runs/testing";
import {
  findRunSession,
  latestRunSession,
  makeAgentSessions,
  openRunSession,
  reactivateSession,
  runsWithConversation,
} from "./agent-sessions";
import { agentSessions, agentStreamItems } from "./schema";
import { createAgentSessionsFactory, createAgentStreamItemsFactory } from "./testing";

const setup = () => {
  const { db } = openTestDb(agentSessions);
  return { db, sessions: makeAgentSessions(db) };
};

const upsert = {
  sessionId: "ses_1",
  runId: "run_1",
  stageId: "generate",
  protocol: "claude-agent-rpc",
  providerId: "claude",
  nativeSessionId: "native-a",
  workspacePath: "/work/a",
  parentSessionId: "ses_0",
  forkedFromTurn: 3,
} as const;

describe("agent sessions", () => {
  // An older worker or script still says "acp" for Antigravity.
  it.effect("stores a session under its protocol's present name", () => Effect.gen(function* () {
    const { db, sessions } = setup();
    yield* sessions.upsert({ ...upsert, protocol: "acp" });
    openRunSession(db, { sessionId: "ses_2", runId: "run_1", stageId: "generate", protocol: "acp", providerId: "agy", nativeSessionId: "", at: "2026-01-01T00:00:00Z" });
    for (const id of ["ses_1", "ses_2"]) expect(yield* sessions.get(id)).toMatchObject({ protocol: "agy-stream-json" });
  }));

  it.effect("a repeat upsert refreshes the native id and status, keeping the workspace unless one is named", () => Effect.gen(function* () {
    const { sessions } = setup();
    yield* sessions.upsert(upsert);
    yield* sessions.upsert({ sessionId: "ses_1", protocol: "codex-app-server", providerId: "codex", nativeSessionId: "native-b", status: "completed" });
    expect(yield* sessions.get("ses_1")).toMatchObject({
      run_id: "run_1",
      stage_id: "generate",
      protocol: "claude-agent-rpc",
      provider_id: "claude",
      native_session_id: "native-b",
      workspace_path: "/work/a",
      parent_session_id: "ses_0",
      forked_from_turn: 3,
      status: "completed",
    });

    yield* sessions.upsert({ ...upsert, workspacePath: "/work/b" });
    expect((yield* sessions.get("ses_1"))?.workspace_path).toBe("/work/b");
    expect((yield* sessions.get("ses_1"))?.status).toBe("active");
  }));

  it.effect("lists a run's sessions newest first, and the 100 most recent when no run is named", () => Effect.gen(function* () {
    const { db, sessions } = setup();
    for (let i = 0; i < 102; i += 1) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
      yield* Effect.promise(() => db.insert(agentSessions).values(
        createAgentSessionsFactory({ session_id: `ses_${i}`, run_id: i < 2 ? "run_a" : "run_b", updated_at: at }),
      ));
    }
    expect((yield* sessions.list("run_a")).map((s) => s.session_id)).toEqual(["ses_1", "ses_0"]);
    const recent = yield* sessions.list();
    expect(recent).toHaveLength(100);
    expect(recent[0]?.session_id).toBe("ses_101");
    expect(yield* sessions.list("")).toHaveLength(100);
  }));

  it.effect("tells of each session in the list what its run makes, how long its agent worked and how much it has in mind", () => Effect.gen(function* () {
    const { db } = openTestDb(agentSessions, agentStreamItems, factoryRuns);
    const sessions = makeAgentSessions(db);
    const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    insertRuns(db, { id: "run_1", title: "How tides work", status: "running" });
    const began = (session_id: string, run_id: string | null, second: number) =>
      db.insert(agentSessions).values(createAgentSessionsFactory({ session_id, run_id, created_at: at(0), updated_at: at(second) })).run();
    const did = (session_id: string, second: number, item: Partial<typeof agentStreamItems.$inferInsert>) =>
      db.insert(agentStreamItems).values(createAgentStreamItemsFactory({ id: `${session_id}-${second}`, session_id, run_id: "run_1", created_at: at(second), status: "completed", ...item })).run();
    began("silent", null, 1);
    began("cleaned-up", "run_gone", 2);
    began("busy", "run_1", 3);
    did("busy", 1, { item_type: "message_delta", duration_ms: 40_000 });
    did("busy", 2, { item_type: "token_usage", used_tokens: 90_000, max_tokens: 400_000 });
    did("busy", 3, { item_type: "message_delta", duration_ms: 20_000, status: "failed" });
    did("busy", 4, { item_type: "command_execution", duration_ms: 9_000 });
    did("busy", 5, { item_type: "token_usage", used_tokens: 120_000, max_tokens: 0 });
    // Older workers wrote down a guess here.
    did("busy", 6, { item_type: "context_compaction", used_tokens: 7, max_tokens: 8 });
    did("busy", 7, { item_type: "message_delta", status: "inProgress" });

    const listed = yield* sessions.listInDetail();
    const nothing = { run_title: null, run_status: null, worked_ms: null, working_since: null, used_tokens: null, max_tokens: null };
    expect(listed).toEqual([
      expect.objectContaining({ session_id: "busy", run_title: "How tides work", run_status: "running", worked_ms: 60_000, working_since: at(7), used_tokens: 120_000, max_tokens: 400_000 }),
      expect.objectContaining({ session_id: "cleaned-up", ...nothing }),
      expect.objectContaining({ session_id: "silent", ...nothing }),
    ]);
    expect(listed).toMatchObject([...(yield* sessions.list())]);
    expect((yield* sessions.listInDetail("run_1")).map(({ session_id }) => session_id)).toEqual(["busy"]);
  }));

  it("finds, opens and reactivates a run's sessions inside the caller's transaction", () => {
    const { db } = setup();
    db.transaction(
      (tx) => {
        openRunSession(tx, {
          sessionId: "ses_old",
          runId: "run_1",
          stageId: "plan",
          protocol: "pi-rpc",
          providerId: "pi",
          nativeSessionId: "",
          at: "2026-01-01T00:00:00.000Z",
        });
        openRunSession(tx, {
          sessionId: "ses_new",
          runId: "run_1",
          stageId: "generate",
          protocol: "pi-rpc",
          providerId: "pi",
          nativeSessionId: "",
          parentSessionId: "ses_old",
          forkedFromTurn: 2,
          at: "2026-01-02T00:00:00.000Z",
        });
      },
      { behavior: "immediate" },
    );
    expect(findRunSession(db, "run_1", "ses_new")).toMatchObject({ parent_session_id: "ses_old", forked_from_turn: 2, status: "active" });
    expect(findRunSession(db, "run_other", "ses_new")).toBeUndefined();
    expect(findRunSession(db, "run_1", undefined)?.session_id).toBe("ses_new");
    expect(latestRunSession(db, "run_1")?.session_id).toBe("ses_new");
    expect(latestRunSession(db, "run_1", "plan")?.session_id).toBe("ses_old");
    expect(latestRunSession(db, "run_1", "review")).toBeUndefined();

    db.update(agentSessions).set({ status: "paused" }).run();
    reactivateSession(db, "ses_old", "2026-01-03T00:00:00.000Z");
    expect(findRunSession(db, "run_1", "ses_old")).toMatchObject({ status: "active", updated_at: "2026-01-03T00:00:00.000Z" });
    expect(findRunSession(db, "run_1", "ses_new")?.status).toBe("paused");
    expect(latestRunSession(db, "run_1")?.session_id).toBe("ses_old");
  });

  it.effect("knows which runs have a conversation to go on with: one that its provider has named", () => Effect.gen(function* () {
    const { db, sessions } = setup();
    yield* sessions.upsert({ ...upsert, runId: "talked" });
    // It was asked, and nothing came of it before the worker was gone.
    yield* sessions.upsert({ ...upsert, sessionId: "ses_2", nativeSessionId: "ses_2", runId: "silent" });
    expect([...runsWithConversation(db, ["talked", "silent", "none"])]).toEqual(["talked"]);
    expect([...runsWithConversation(db, [])]).toEqual([]);
  }));

  it.effect("reports a database failure as a db_error", () => Effect.gen(function* () {
    const exit = yield* Effect.exit(makeAgentSessions(openTestDb().db).get("ses_1"));
    expect(JSON.stringify(exit)).toContain('"code":"db_error"');
  }));
});
