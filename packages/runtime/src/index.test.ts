import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { closeWithTest, tempDir } from "@factorify/testing/testing";
import { attempt, ControlPlaneError, type ControlPlaneSqlite, inTransaction, isRecent, median, refuse, utcDayStart } from "./index";

const jobs = sqliteTable("jobs", { id: text("id").primaryKey(), tries: integer("tries").notNull() });

/** A database file with one job, and a second connection to it, as another process has. */
const openTwice = () => {
  const path = join(tempDir(), "jobs.db");
  const [mine, theirs] = [closeWithTest(new DatabaseSync(path)), closeWithTest(new DatabaseSync(path))];
  mine.exec("PRAGMA journal_mode = WAL; CREATE TABLE jobs (id TEXT PRIMARY KEY, tries INTEGER NOT NULL); INSERT INTO jobs VALUES ('a', 0)");
  return { db: drizzle({ client: mine }), mine, theirs };
};

const triesOf = (db: ControlPlaneSqlite) => db.select().from(jobs).where(eq(jobs.id, "a")).get()?.tries;

describe("database work as an Effect", () => {
  it.effect("fails with a conflict that names the column of a row that is there already", () => Effect.gen(function* () {
    const { db } = openTwice();
    const failure = yield* Effect.flip(attempt("run", () => db.insert(jobs).values({ id: "a", tries: 1 }).run()));
    expect(failure).toBeInstanceOf(ControlPlaneError);
    expect(failure).toMatchObject({ code: "conflict", message: "Already exists (jobs.id)" });
  }));

  it.effect("names the work in the message of any other failure of the database", () => Effect.gen(function* () {
    const { db } = openTwice();
    expect(yield* Effect.flip(attempt("all", () => db.run("SELECT * FROM nowhere")))).toMatchObject({
      code: "db_error",
      message: "SQLite all failed: no such table: nowhere",
    });
  }));

  it.effect("answers what the transaction answers, and keeps what it wrote", () => Effect.gen(function* () {
    const { db } = openTwice();
    const more: number = yield* inTransaction(db, (tx) => {
      const changed = tx.update(jobs).set({ tries: 1 }).run();
      return Number(changed.changes) === 1 ? 2 : refuse("not_found", "There is no such job");
    });
    expect(more).toBe(2);
    expect(triesOf(db)).toBe(1);
  }));

  it.effect("says what went wrong when SQLite has ended the transaction itself, as it does on a full disk", () => Effect.gen(function* () {
    const { db, mine } = openTwice();
    db.run("CREATE TRIGGER full BEFORE UPDATE ON jobs WHEN NEW.tries = 2 BEGIN SELECT RAISE(ROLLBACK, 'disk is full'); END");
    const write = (tries: number) => inTransaction(db, (tx) => [1, tries].map((n) => tx.update(jobs).set({ tries: n }).run()));
    expect(yield* Effect.flip(write(2))).toMatchObject({ code: "db_error", message: "SQLite tx failed: disk is full" });
    expect(triesOf(db)).toBe(0);

    // What is written reaches the file with the commit, so that is where a full disk is mostly met.
    const prepare = mine.prepare.bind(mine);
    const spy = vi.spyOn(mine, "prepare").mockImplementation((query) => {
      if (query !== "commit") return prepare(query);
      mine.exec("ROLLBACK");
      throw new Error("disk is full");
    });
    expect(yield* Effect.flip(write(3))).toMatchObject({ code: "db_error", message: "SQLite tx failed: disk is full" });
    spy.mockRestore();
    expect(triesOf(db)).toBe(0);
  }));

  it.effect("fails with a refusal that the transaction returned, and keeps what was written before it", () => Effect.gen(function* () {
    const { db } = openTwice();
    const failure = yield* Effect.flip(inTransaction(db, (tx) => {
      tx.update(jobs).set({ tries: 1 }).run();
      return refuse("conflict", "It has run already");
    }));
    expect(failure).toMatchObject({ code: "conflict", message: "It has run already" });
    expect(triesOf(db)).toBe(1);
  }));

  it.effect("writes nothing when a query of the transaction fails", () => Effect.gen(function* () {
    const { db } = openTwice();
    const failure = yield* Effect.flip(inTransaction(db, (tx) => {
      tx.update(jobs).set({ tries: 1 }).run();
      tx.insert(jobs).values({ id: "a", tries: 1 }).run();
    }));
    expect(failure).toMatchObject({ code: "conflict", message: "Already exists (jobs.id)" });
    expect(triesOf(db)).toBe(0);
  }));

  it.effect("takes the write lock at once, unless it only reads", () => Effect.gen(function* () {
    const { db, theirs } = openTwice();
    theirs.exec("BEGIN IMMEDIATE");
    expect(yield* Effect.flip(inTransaction(db, triesOf))).toMatchObject({ code: "db_error", message: "SQLite tx failed: database is locked" });
    expect(yield* inTransaction(db, triesOf, "deferred")).toBe(0);
    theirs.exec("ROLLBACK");
  }));
});

it("begins the day at midnight UTC, whatever the time zone of the machine", () => {
  expect(["2026-06-01T00:00:00.000Z", "2026-06-01T23:59:59.999Z", "2026-06-02T01:30:00+02:00"].map((at) => utcDayStart(new Date(at)))).toEqual(
    Array(3).fill("2026-06-01T00:00:00.000Z"),
  );
});

it("takes a time for recent while it lasts, but not one yet to come, as when the clock was put back", () => {
  const now = new Date("2026-06-01T12:00:00.000Z");
  const minutesAgo = (minutes: number) => now.getTime() - minutes * 60_000;
  expect([undefined, minutesAgo(60), minutesAgo(59), minutesAgo(0), minutesAgo(-1)].map((at) => isRecent(at, 3_600_000, now))).toEqual([false, false, true, true, false]);
});

it("takes the middle value for the median, or the mean of the two in the middle", () => {
  expect([[], [7], [10, 9, 1], [100, 2, 1, 4]].map(median)).toEqual([0, 7, 9, 3]);
});
