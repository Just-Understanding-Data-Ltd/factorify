import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeAgentTranscripts } from "@tx-agent-kit/agents";
import { makeRunHierarchy } from "@tx-agent-kit/factory-runs";
import { parseJson } from "../use-cases/testing";
import { runMigrations } from "./migrations";
import { openSqliteDb, type SqliteDb } from "./sqlite";

// The run hierarchy and transcript services against the control plane's real DDL, including the
// tables they read through interim SQL (artifacts, agent_sessions).

const migrated = async (): Promise<SqliteDb> => {
  const db = await Effect.runPromise(openSqliteDb(":memory:"));
  await Effect.runPromise(runMigrations(db));
  return db;
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const failure = async <A, E>(effect: Effect.Effect<A, E>): Promise<E> => Effect.runPromise(Effect.flip(effect));

const addArtifact = (db: SqliteDb, id: string, runId: string, mimeType: string): void => {
  db.raw
    .prepare(
      `INSERT INTO artifacts (id, run_id, filename, mime_type, backend, storage_key, uri, sha256, bytes, retention_class, created_at)
       VALUES (?, ?, ?, ?, 'local', ?, ?, 'abc', 42, 'attachment', '2026-12-01T00:00:00.000Z')`,
    )
    .run(id, runId, `${id}.bin`, mimeType, id, `file:///${id}`);
};

const addSession = (
  db: SqliteDb,
  sessionId: string,
  runId: string,
  updatedAt: string,
  fork?: { readonly parent: string; readonly turn: number },
): void => {
  db.raw
    .prepare(
      `INSERT INTO agent_sessions
       (session_id, run_id, stage_id, protocol, provider_id, native_session_id, parent_session_id, forked_from_turn, created_at, updated_at)
       VALUES (?, ?, 'edit', 'codex-app-server', 'codex', '', ?, ?, ?, ?)`,
    )
    .run(sessionId, runId, fork?.parent ?? null, fork?.turn ?? null, updatedAt, updatedAt);
};

/** A running run whose lease `workerId` holds for attempt `attempt`. */
const leaseRun = (db: SqliteDb, runId: string, workerId: string, attempt: number): void => {
  db.raw
    .prepare(
      `INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, current_stage,
         leased_by_worker, lease_expires_at, attempts, created_at, updated_at)
       VALUES (?, 'f1', 'default', 'Run', 'sha', '{}', 'running', 'generate', ?, '2099-01-01T00:00:00.000Z', ?, 'then', 'then')`,
    )
    .run(runId, workerId, attempt);
};

describe("run hierarchy service", () => {
  it("numbers a stage's attempts and keeps the stored fields an update leaves out", async () => {
    const db = await migrated();
    const hierarchy = makeRunHierarchy(db.orm);
    const base = { stageId: "generate", activityName: "render" } as const;
    leaseRun(db, "run_a", "w1", 1);
    const holder = { workerId: "w1", attempt: 1 };

    const first = await run(
      hierarchy.upsertActivity("run_a", { ...base, status: "running", workerId: "w1", inputJson: '{"a":1}' }, holder),
    );
    const second = await run(hierarchy.upsertActivity("run_a", { ...base, status: "scheduled" }, holder));
    expect([first.attempt, second.attempt]).toEqual([1, 2]);
    expect(first.started_at).not.toBeNull();
    expect(first.completed_at).toBeNull();

    const done = await run(hierarchy.upsertActivity("run_a", { ...base, activityId: first.id, status: "completed" }, holder));
    expect(done).toMatchObject({ id: first.id, attempt: 1, worker_id: "w1", input_json: '{"a":1}', started_at: first.started_at });
    expect(done.completed_at).not.toBeNull();
    expect((await run(hierarchy.listActivities("run_a", "generate"))).map((a) => a.id)).toEqual([first.id, second.id]);
    db.raw.close();
  });
});

describe("agent transcript service", () => {
  it("resolves a message's attachments and refuses unknown, foreign or unsupported ones", async () => {
    const db = await migrated();
    const transcripts = makeAgentTranscripts(db.orm);
    addArtifact(db, "art_png", "run_a", "image/png");
    addArtifact(db, "art_pdf", "run_a", "application/pdf");
    addArtifact(db, "art_other", "run_b", "image/png");
    const turn = { sessionId: "s1", stageId: "edit", role: "user", contentText: "look" } as const;

    const first = await run(transcripts.recordMessage("run_a", { ...turn, attachmentIds: ["art_png"] }));
    expect(first.turn_index).toBe(0);
    expect(parseJson(first.attachments_json)).toEqual([
      {
        artifactId: "art_png",
        mimeType: "image/png",
        filename: "art_png.bin",
        mediaUrl: "/v1/artifacts/run_a/art_png.bin",
        bytes: 42,
        sha256: "abc",
      },
    ]);
    expect((await run(transcripts.recordMessage("run_a", turn))).turn_index).toBe(1);

    for (const [ids, message] of [
      [["art_missing"], 'Attachment "art_missing" not found for run "run_a"'],
      [["art_other"], 'Attachment "art_other" not found for run "run_a"'],
      [["art_pdf"], 'Attachment "art_pdf" has unsupported MIME type "application/pdf"'],
      [Array.from({ length: 21 }, () => "art_png"), "At most 20 attachments are allowed per turn"],
    ] as const) {
      expect(await failure(transcripts.recordMessage("run_a", { ...turn, attachmentIds: ids }))).toMatchObject({
        code: "bad_request",
        message,
      });
    }
    expect(await run(transcripts.listMessages("run_a"))).toHaveLength(2);
    db.raw.close();
  });

  it("reads a forked session through its parent's turns up to the fork point", async () => {
    const db = await migrated();
    const transcripts = makeAgentTranscripts(db.orm);
    addSession(db, "parent", "run_a", "2026-12-01T00:00:00.000Z");
    addSession(db, "child", "run_a", "2026-12-02T00:00:00.000Z", { parent: "parent", turn: 1 });
    for (const text of ["p0", "p1", "p2"]) {
      await run(transcripts.recordMessage("run_a", { sessionId: "parent", stageId: "edit", role: "user", contentText: text }));
    }
    await run(transcripts.recordMessage("run_a", { sessionId: "child", stageId: "edit", role: "user", contentText: "c0" }));

    const thread = await run(transcripts.listMessages("run_a", { sessionId: "child" }));
    expect(thread.map((m) => m.content_text)).toEqual(["p0", "p1", "c0"]);
    db.raw.close();
  });

  it("refuses a stream item id another run already uses", async () => {
    const db = await migrated();
    const transcripts = makeAgentTranscripts(db.orm);
    const item = { itemId: "itm_1", sessionId: "s1", stageId: "edit", itemType: "reasoning" } as const;
    await run(transcripts.upsertStreamItem("run_a", item));
    expect(await failure(transcripts.upsertStreamItem("run_b", item))).toMatchObject({
      code: "conflict",
      message: 'Stream item "itm_1" belongs to another run',
    });
    db.raw.close();
  });

  it("compacts the run's latest session from its last reported token usage", async () => {
    const db = await migrated();
    const transcripts = makeAgentTranscripts(db.orm);
    addSession(db, "old", "run_a", "2026-12-01T00:00:00.000Z");
    addSession(db, "new", "run_a", "2026-12-02T00:00:00.000Z");
    for (const text of ["a", "b", "c", "d"]) {
      await run(transcripts.recordMessage("run_a", { sessionId: "new", stageId: "edit", role: "user", contentText: text }));
    }
    await run(
      transcripts.upsertStreamItem("run_a", {
        sessionId: "new",
        stageId: "edit",
        itemType: "token_usage",
        usedTokens: 100_000,
        maxTokens: 400_000,
      }),
    );

    const out = await run(transcripts.compactSession("run_a", {}));
    expect(out).toMatchObject({
      sessionId: "new",
      stageId: "edit",
      beforeTokens: 100_000,
      afterTokens: 28_000,
      maxTokens: 400_000,
      compactedCount: 2,
    });
    expect(out.item).toMatchObject({
      item_type: "context_compaction",
      protocol: "codex-app-server",
      turn_index: 4,
      used_tokens: 28_000,
      detail_text: "Compacted 2 earlier turns (100k -> 28k tokens)",
    });
    db.raw.close();
  });
});
