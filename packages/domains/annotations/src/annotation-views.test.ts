import { DatabaseSync } from "node:sqlite";
import { eq, getTableColumns, getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { defaultAnnotationViewConfig } from "./annotation-view";
import { applyVerticalAnnotationView, makeAnnotationViews } from "./annotation-views";
import { annotationViews } from "./schema.control-plane";

// The control plane creates this table with hand-written DDL that drizzle-parity.test.ts holds
// equal to the Drizzle definition, so a table built from the definition is the same table.
const createTable = (raw: DatabaseSync, table: SQLiteTable): void => {
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const constraint = column.primary ? " PRIMARY KEY" : column.notNull ? " NOT NULL" : "";
    return `${column.name} ${column.getSQLType()}${constraint}`;
  });
  raw.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(", ")})`);
};

const setup = () => {
  const raw = new DatabaseSync(":memory:");
  createTable(raw, annotationViews);
  const db = drizzle({ client: raw });
  return { db, views: makeAnnotationViews(db) };
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const preset = (presetName: string) => ({ ...defaultAnnotationViewConfig("fac"), presetName });

const stored = (db: ReturnType<typeof setup>["db"]) =>
  db.select().from(annotationViews).where(eq(annotationViews.factory_id, "fac")).get();

describe("annotation views", () => {
  it("reads the generic default until a view is saved, then the saved view", async () => {
    const { views } = setup();
    expect(await run(views.get("fac"))).toEqual(defaultAnnotationViewConfig("fac"));
    await run(views.save("fac", { ...preset("mine"), factoryId: "other" }));
    expect(await run(views.get("fac"))).toEqual({ ...preset("mine"), factoryId: "fac" });
  });

  it("reads a stored view that no longer decodes as the generic default", async () => {
    const { db, views } = setup();
    await db.insert(annotationViews).values({ factory_id: "fac", config_json: '{"presetName":1}', updated_at: "t" });
    expect(await run(views.get("fac"))).toEqual(defaultAnnotationViewConfig("fac"));
  });

  it("follows the vertical's view until an operator edits it, and Reset restores the vertical's view", async () => {
    const { db, views } = setup();
    applyVerticalAnnotationView(db, { factoryId: "fac", view: preset("v1"), at: "t1" });
    expect(await run(views.get("fac"))).toEqual(preset("v1"));
    applyVerticalAnnotationView(db, { factoryId: "fac", view: preset("v2"), at: "t2" });
    expect(await run(views.get("fac"))).toEqual(preset("v2"));

    await run(views.save("fac", preset("operator")));
    applyVerticalAnnotationView(db, { factoryId: "fac", view: preset("v3"), at: "t3" });
    expect((await run(views.get("fac"))).presetName).toBe("operator");
    expect(stored(db)?.plugin_config_json).toBe(JSON.stringify(preset("v3")));

    expect(await run(views.reset("fac"))).toEqual(preset("v3"));
    expect(await run(views.get("fac"))).toEqual(preset("v3"));
  });

  it("replaces a pre-recording row only while it still holds the generic default", async () => {
    const { db } = setup();
    await db.insert(annotationViews).values({ factory_id: "fac", config_json: JSON.stringify(defaultAnnotationViewConfig("fac")), updated_at: "t0" });
    applyVerticalAnnotationView(db, { factoryId: "fac", view: preset("v1"), at: "t1" });
    expect(stored(db)).toMatchObject({ config_json: JSON.stringify(preset("v1")), updated_at: "t1" });

    await db.update(annotationViews).set({ config_json: JSON.stringify(preset("edited")), plugin_config_json: null });
    applyVerticalAnnotationView(db, { factoryId: "fac", view: undefined, at: "t2" });
    expect(stored(db)).toMatchObject({
      config_json: JSON.stringify(preset("edited")),
      plugin_config_json: JSON.stringify(defaultAnnotationViewConfig("fac")),
      updated_at: "t1",
    });
  });

  it("Reset without a vertical view forgets the saved view", async () => {
    const { db, views } = setup();
    await run(views.save("fac", preset("mine")));
    expect(await run(views.reset("fac"))).toEqual(defaultAnnotationViewConfig("fac"));
    expect(stored(db)).toBeUndefined();
  });
});
