import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { openTestDb } from "@factorify/testing/testing";
import { findStoredRows, keyOf, readStoredRows, storedRowWriter } from "./stored-rows";

const jobs = sqliteTable("jobs", {
  title: text("title").notNull().default("none"),
  id: text("id").primaryKey(),
  score: real("score"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
});

const row = (id: string) => ({ id, title: `Job ${id}`, score: id === "b" ? null : 0.5, enabled: id !== "c" });

describe("the rows of a table that only its definition is known of", () => {
  it("reads every row in the order they were written, and adds them to another database as they are", () => {
    const [from, to] = [openTestDb(jobs), openTestDb(jobs)];
    const ids = ["c", "a", "b", ...Array.from({ length: 1200 }, (_, n) => `job-${1200 - n}`)];
    const addTo = (db: typeof from.db) => storedRowWriter(db, jobs);
    ids.map(row).forEach(addTo(from.db));
    from.db.run(sql`DELETE FROM jobs WHERE id = 'job-1000'`);
    const batches = [...readStoredRows(from.db, jobs)];
    expect(batches.map(({ length }) => length)).toEqual([500, 500, 202]);
    batches.flat().forEach(addTo(to.db));
    expect(to.raw.prepare("SELECT * FROM jobs ORDER BY rowid").all()).toEqual(from.raw.prepare("SELECT * FROM jobs ORDER BY rowid").all());
    expect(to.raw.prepare("SELECT * FROM jobs LIMIT 3").all()).toMatchObject([
      { id: "c", score: 0.5, enabled: 0 },
      { id: "a", enabled: 1 },
      { id: "b", score: null },
    ]);
  });

  it("finds the rows that there are of some keys", () => {
    const { db } = openTestDb(jobs);
    ["a", "b"].map(row).forEach(storedRowWriter(db, jobs));
    expect(findStoredRows(db, jobs, ["b", "x"])).toEqual(new Map([["b", row("b")]]));
    expect(findStoredRows(db, jobs, []).size).toBe(0);
    expect(keyOf(jobs, row("a"))).toBe("a");
  });

  it("reads nothing of an empty table", () => {
    expect([...readStoredRows(openTestDb(jobs).db, jobs)]).toEqual([]);
  });
});
