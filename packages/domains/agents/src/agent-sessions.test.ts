import { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  findRunSession,
  latestRunSession,
  makeAgentSessions,
  openRunSession,
  reactivateSession,
} from "./agent-sessions";
import { agentSessions, agentThreads } from "./schema";
import { createAgentSessionsFactory, createAgentThreadsFactory } from "./testing";

// The control plane creates these tables with hand-written DDL that drizzle-parity.test.ts holds
// equal to the Drizzle definitions, so a table built from the definitions is the same table.
const createTable = (raw: DatabaseSync, table: SQLiteTable): void => {
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const fallback = typeof column.default === "string" ? ` DEFAULT '${column.default}'` : "";
    const constraint = column.primary ? " PRIMARY KEY" : column.notNull ? " NOT NULL" : "";
    return `${column.name} ${column.getSQLType()}${constraint}${fallback}`;
  });
  raw.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(", ")})`);
};

const setup = () => {
  const raw = new DatabaseSync(":memory:");
  createTable(raw, agentSessions);
  createTable(raw, agentThreads);
  const db = drizzle({ client: raw });
  return { db, sessions: makeAgentSessions(db) };
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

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
};

describe("agent sessions", () => {
  // An older worker or script still says "acp" for Antigravity.
  it("stores a session under its protocol's present name", async () => {
    const { db, sessions } = setup();
    await run(sessions.upsert({ ...upsert, protocol: "acp" }));
    openRunSession(db, { sessionId: "ses_2", runId: "run_1", stageId: "generate", protocol: "acp", providerId: "agy", nativeSessionId: "", at: "2026-01-01T00:00:00Z" });
    for (const id of ["ses_1", "ses_2"]) expect(await run(sessions.get(id))).toMatchObject({ protocol: "agy-stream-json" });
  });

  it("a repeat upsert refreshes the native id and status, keeping the workspace unless one is named", async () => {
    const { sessions } = setup();
    await run(sessions.upsert(upsert));
    await run(
      sessions.upsert({ sessionId: "ses_1", protocol: "codex-app-server", providerId: "codex", nativeSessionId: "native-b", status: "completed" }),
    );
    expect(await run(sessions.get("ses_1"))).toMatchObject({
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

    await run(sessions.upsert({ ...upsert, workspacePath: "/work/b" }));
    expect((await run(sessions.get("ses_1")))?.workspace_path).toBe("/work/b");
    expect((await run(sessions.get("ses_1")))?.status).toBe("active");
  });

  it("lists a run's sessions newest first, and the 100 most recent when no run is named", async () => {
    const { db, sessions } = setup();
    for (let i = 0; i < 102; i += 1) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
      await db.insert(agentSessions).values(
        createAgentSessionsFactory({ session_id: `ses_${i}`, run_id: i < 2 ? "run_a" : "run_b", updated_at: at }),
      );
    }
    expect((await run(sessions.list("run_a"))).map((s) => s.session_id)).toEqual(["ses_1", "ses_0"]);
    const recent = await run(sessions.list());
    expect(recent).toHaveLength(100);
    expect(recent[0]?.session_id).toBe("ses_101");
    expect(await run(sessions.list(""))).toHaveLength(100);
  });

  it("lists a session's thread events by turn, then time", async () => {
    const { db, sessions } = setup();
    for (const [id, turn, at] of [
      ["ev_c", 1, "2026-01-01T00:00:00.000Z"],
      ["ev_b", 0, "2026-01-01T00:00:02.000Z"],
      ["ev_a", 0, "2026-01-01T00:00:01.000Z"],
    ] as const) {
      await db.insert(agentThreads).values(createAgentThreadsFactory({ id, session_id: "ses_1", turn_index: turn, created_at: at }));
    }
    await db.insert(agentThreads).values(createAgentThreadsFactory({ id: "ev_other", session_id: "ses_2" }));
    expect((await run(sessions.listThreadEvents("ses_1"))).map((e) => e.id)).toEqual(["ev_a", "ev_b", "ev_c"]);
  });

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

  it("reports a database failure as a db_error", async () => {
    const raw = new DatabaseSync(":memory:");
    const exit = await Effect.runPromiseExit(makeAgentSessions(drizzle({ client: raw })).get("ses_1"));
    expect(JSON.stringify(exit)).toContain('"code":"db_error"');
  });
});
