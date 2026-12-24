import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { openTestDb } from "@factorify/testing/testing";
import { makeAuditLog } from "./audit-log";
import { auditLog } from "./schema";

const AT = "2026-06-01T12:00:00.000Z";

const setup = () => {
  const { db } = openTestDb(auditLog);
  return { db, log: makeAuditLog(db) };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("the audit log", () => {
  it.effect("keeps who did what, when and to what, with {} for an entry without a detail", () => Effect.gen(function* () {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(AT) });
    const { db, log } = setup();
    const entry = { actor: "operator", action: "queue.pause", resourceType: "queue", resourceId: "ü_%" };
    yield* log.record(entry);
    yield* log.record({ ...entry, detail: { status: "paused", was: null } });
    const rows = db.select().from(auditLog).all();
    const row = { actor: "operator", action: "queue.pause", resource_type: "queue", resource_id: "ü_%", created_at: AT };
    expect(rows).toMatchObject([{ ...row, detail_json: "{}" }, { ...row, detail_json: '{"status":"paused","was":null}' }]);
    for (const { id } of rows) expect(id).toMatch(/^aud_/);
  }));

  it.effect("pages from the newest, in the order of the ids for entries of one moment, and shows one more when there are more", () => Effect.gen(function* () {
    const { db, log } = setup();
    expect(yield* log.page({ limit: 2 })).toEqual([]);
    for (const [id, created_at] of [["aud_b", AT], ["aud_d", "2026-06-01T11:00:00.000Z"], ["aud_c", AT], ["aud_a", AT]] as const) {
      db.insert(auditLog).values({ id, actor: "operator", action: "x", resource_type: "queue", resource_id: "q", created_at }).run();
    }
    const ids = (limit: number, afterId?: string) => Effect.gen(function* () {
      const after = afterId === undefined ? undefined : { createdAt: AT, id: afterId };
      return (yield* log.page({ after, limit })).map(({ id }) => id);
    });
    expect(yield* ids(2)).toEqual(["aud_c", "aud_b", "aud_a"]);
    expect(yield* ids(2, "aud_b")).toEqual(["aud_a", "aud_d"]);
    expect(yield* ids(2, "aud_a")).toEqual(["aud_d"]);
  }));

  it.effect("fails as every operation of the control plane does", () => Effect.gen(function* () {
    const log = makeAuditLog(openTestDb().db);
    expect(yield* Effect.flip(log.page({ limit: 1 }))).toMatchObject({ code: "db_error", message: "SQLite all failed: no such table: audit_log" });
    const entry = { actor: "operator", action: "x", resourceType: "queue", resourceId: "q" };
    expect(yield* Effect.flip(log.record(entry))).toMatchObject({ code: "db_error", message: "SQLite run failed: no such table: audit_log" });
  }));
});
