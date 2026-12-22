import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { beforeEach, describe, expect, it } from "vitest";
import { resetRowSequence, rowBuilder } from "./index";

// oxlint-disable-next-line agent-kit/domain-schema -- test-only table fixture
const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  parent_id: text("parent_id"),
  body: text("body").notNull(),
  status: text("status", { enum: ["open", "done"] }).notNull(),
  language: text("language").notNull().default("en"),
  pinned: integer("pinned", { mode: "boolean" }).notNull(),
  views: integer("views").notNull(),
  updated_at: integer("updated_at").notNull(),
});

describe("rowBuilder", () => {
  beforeEach(resetRowSequence);

  it("fills every column the test leaves out with a valid value", () => {
    expect(rowBuilder(notes)()).toEqual({
      id: "notes_000001",
      parent_id: null,
      body: "body_1",
      status: "open",
      language: "en",
      pinned: false,
      views: 1,
      updated_at: Date.UTC(2026, 0, 1, 0, 0, 1),
    });
  });

  it("keeps the values the test names and gives each row its own id", () => {
    const note = rowBuilder(notes);
    const [first, second] = [note({ body: "first", parent_id: "notes_9" }), note()];
    expect(first).toMatchObject({ id: "notes_000001", body: "first", parent_id: "notes_9" });
    expect(second).toMatchObject({ id: "notes_000002", body: "body_2" });
  });

  it("refuses a value the table's schema does not allow", () => {
    const overrides = { views: Number.NaN };
    expect(() => rowBuilder(notes)(overrides)).toThrow();
  });
});
