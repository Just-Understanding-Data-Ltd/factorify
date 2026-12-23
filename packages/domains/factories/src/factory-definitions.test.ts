import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import { openTestDb, run } from "@factorify/testing/testing";
import { makeFactoryDefinitions, upsertFactory } from "./factory-definitions";
import { factories } from "./schema";

const declared = {
  id: "news",
  name: "News",
  version: "1",
  output_type: "text",
  default_rubric_id: "clear",
  approval_mode: "auto_approve",
  auto_approve_min_score: 90,
  plugin_id: "press",
  workflow_name: "write",
  workflow_version: 1,
  agents_json: `[{"name":"writer"}]`,
  reward_json: "{}",
  improve_json: "{}",
  updated_at: "then",
};

const setup = () => {
  const { db } = openTestDb(factories);
  return { db, definitions: makeFactoryDefinitions(db) };
};

describe("a factory that a vertical declares", () => {
  it("is stored as it is given, and one without a score to approve by has none", async () => {
    const { db, definitions } = setup();
    upsertFactory(db, declared);
    expect(await run(definitions.find("news"))).toEqual({ ...declared, payload_schema_json: "[]" });
    // The table's own default is 88, which nobody asked for.
    upsertFactory(db, { ...declared, id: "plain", auto_approve_min_score: null });
    expect((await run(definitions.find("plain")))?.auto_approve_min_score).toBeNull();
  });

  it("replaces all of what it was but its payload schema, and no other factory", async () => {
    const { db, definitions } = setup();
    upsertFactory(db, declared);
    upsertFactory(db, { ...declared, id: "other" });
    db.update(factories).set({ payload_schema_json: `[{"key":"topic"}]` }).where(eq(factories.id, "news")).run();
    const next = {
      id: "news", name: "Nieuws", version: "2", output_type: "page", default_rubric_id: "short", approval_mode: "needs_human_approve", auto_approve_min_score: null,
      plugin_id: "desk", workflow_name: null, workflow_version: null, agents_json: "[]", reward_json: null, improve_json: null, updated_at: "later",
    };
    upsertFactory(db, next);
    expect(await run(definitions.find("news"))).toEqual({ ...next, payload_schema_json: `[{"key":"topic"}]` });
    expect(await run(definitions.find("other"))).toEqual({ ...declared, id: "other", payload_schema_json: "[]" });
  });
});

it("lists every factory but the one of proposals by id, and finds one by exactly its id", async () => {
  const { db, definitions } = setup();
  expect(await run(definitions.list())).toEqual([]);
  for (const id of ["b", PROPOSAL_FACTORY_ID, "a_", "é", "ab"]) upsertFactory(db, { ...declared, id });
  expect((await run(definitions.list())).map(({ id }) => id)).toEqual(["a_", "ab", "b", "é"]);
  expect((await run(definitions.find("a_")))?.id).toBe("a_");
  expect(await run(definitions.find("a%"))).toBeUndefined();
});
