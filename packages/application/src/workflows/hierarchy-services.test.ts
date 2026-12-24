import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeAgentTranscripts } from "@domains/agents";
import { agentSessions } from "@domains/agents/schema";
import { createAgentSessionsFactory } from "@domains/agents/testing";
import { artifacts } from "@domains/factory-runs/schema";
import { createArtifactsFactory } from "@domains/factory-runs/testing";
import { parseJson } from "@factorify/testing/testing";
import { openTestDb } from "../platform/testing";
import type { SqliteDb } from "../platform/db/sqlite";

// The transcript service against the control plane's real DDL, including the artifacts and sessions it reads.

const addArtifact = ({ orm }: SqliteDb, id: string, runId: string, mimeType: string) =>
  orm.insert(artifacts).values(createArtifactsFactory({ id, run_id: runId, filename: `${id}.bin`, mime_type: mimeType, sha256: "abc", bytes: 42 })).run();

const addSession = ({ orm }: SqliteDb, sessionId: string, runId: string, updatedAt: string, fork?: { readonly parent: string; readonly turn: number }) =>
  orm
    .insert(agentSessions)
    .values(createAgentSessionsFactory({ session_id: sessionId, run_id: runId, parent_session_id: fork?.parent, forked_from_turn: fork?.turn, updated_at: updatedAt }))
    .run();

describe("agent transcript service", () => {
  it.effect("resolves a message's attachments and refuses unknown, foreign or unsupported ones", () => Effect.gen(function* () {
    const db = yield* openTestDb();
    const transcripts = makeAgentTranscripts(db.orm);
    addArtifact(db, "art_png", "run_a", "image/png");
    addArtifact(db, "art_pdf", "run_a", "application/pdf");
    addArtifact(db, "art_other", "run_b", "image/png");
    const turn = { sessionId: "s1", stageId: "edit", role: "user", contentText: "look" } as const;

    const first = yield* transcripts.recordMessage("run_a", { ...turn, attachmentIds: ["art_png"] });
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
    expect((yield* transcripts.recordMessage("run_a", turn)).turn_index).toBe(1);

    for (const [ids, message] of [
      [["art_missing"], 'Attachment "art_missing" not found for run "run_a"'],
      [["art_other"], 'Attachment "art_other" not found for run "run_a"'],
      [["art_pdf"], 'Attachment "art_pdf" has unsupported MIME type "application/pdf"'],
      [Array.from({ length: 21 }, () => "art_png"), "At most 20 attachments are allowed per turn"],
    ] as const) {
      expect(yield* Effect.flip(transcripts.recordMessage("run_a", { ...turn, attachmentIds: ids }))).toMatchObject({
        code: "bad_request",
        message,
      });
    }
    expect(yield* transcripts.listMessages("run_a")).toHaveLength(2);
  }));

  it.effect("reads a forked session through its parent's turns up to the fork point", () => Effect.gen(function* () {
    const db = yield* openTestDb();
    const transcripts = makeAgentTranscripts(db.orm);
    addSession(db, "parent", "run_a", "2026-12-01T00:00:00.000Z");
    addSession(db, "child", "run_a", "2026-12-02T00:00:00.000Z", { parent: "parent", turn: 1 });
    for (const text of ["p0", "p1", "p2"]) {
      yield* transcripts.recordMessage("run_a", { sessionId: "parent", stageId: "edit", role: "user", contentText: text });
    }
    yield* transcripts.recordMessage("run_a", { sessionId: "child", stageId: "edit", role: "user", contentText: "c0" });

    const thread = yield* transcripts.listMessages("run_a", { sessionId: "child" });
    expect(thread.map((m) => m.content_text)).toEqual(["p0", "p1", "c0"]);
  }));

  it.effect("refuses a stream item id another run already uses", () => Effect.gen(function* () {
    const db = yield* openTestDb();
    const transcripts = makeAgentTranscripts(db.orm);
    const item = { itemId: "itm_1", sessionId: "s1", stageId: "edit", itemType: "reasoning" } as const;
    yield* transcripts.upsertStreamItem("run_a", item);
    expect(yield* Effect.flip(transcripts.upsertStreamItem("run_b", item))).toMatchObject({
      code: "conflict",
      message: 'Stream item "itm_1" belongs to another run',
    });
  }));
});
