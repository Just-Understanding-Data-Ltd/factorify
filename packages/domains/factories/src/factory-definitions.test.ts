import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { BUILT_IN_FACTORIES } from "@domains/factory-runs";
import { openTestDb } from "@factorify/testing/testing";
import { approvalOf, chooseApproval, makeFactoryDefinitions, upsertFactory } from "./factory-definitions";
import { factories } from "./schema";

/** What a vertical does not say: what a person chose. */
const notDeclared = { chosen_approval_mode: null, chosen_auto_approve_min_score: null };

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
  payload_schema_json: `{"input":{}}`,
  reward_json: "{}",
  improve_json: "{}",
  supervisor_json: "{}",
  unit_name: "article",
  updated_at: "then",
};

const setup = () => {
  const { db } = openTestDb(factories);
  return { db, definitions: makeFactoryDefinitions(db) };
};

describe("a factory that a vertical declares", () => {
  it.effect("is stored as it is given, and one without a score to approve by has none", () => Effect.gen(function* () {
    const { db, definitions } = setup();
    upsertFactory(db, declared);
    expect(yield* definitions.find("news")).toEqual({ ...declared, ...notDeclared });
    // The table's own default is 88, which nobody asked for.
    upsertFactory(db, { ...declared, id: "plain", auto_approve_min_score: null });
    expect((yield* definitions.find("plain"))?.auto_approve_min_score).toBeNull();
  }));

  // @spec INV-WF-107
  it.effect("replaces all of what it was but what a person chose, and no other factory", () => Effect.gen(function* () {
    const { db, definitions } = setup();
    upsertFactory(db, declared);
    upsertFactory(db, { ...declared, id: "other" });
    expect(chooseApproval(db, "news", { mode: "auto_approve", minScore: 70 })).toBe(true);
    const next = {
      id: "news", name: "Nieuws", version: "2", output_type: "page", default_rubric_id: "short", approval_mode: "needs_human_approve", auto_approve_min_score: null,
      plugin_id: "desk", workflow_name: null, workflow_version: null, agents_json: "[]", payload_schema_json: "{}", reward_json: null, improve_json: null, supervisor_json: null, unit_name: null, updated_at: "later",
    };
    upsertFactory(db, next);
    expect(yield* definitions.find("news")).toEqual({ ...next, chosen_approval_mode: "auto_approve", chosen_auto_approve_min_score: 70 });
    expect(yield* definitions.find("other")).toEqual({ ...declared, ...notDeclared, id: "other" });
  }));
});

describe("who approves a factory's work", () => {
  const row = { approval_mode: "auto_approve", auto_approve_min_score: 90, chosen_approval_mode: null, chosen_auto_approve_min_score: null };

  it("is what a person chose, with the score they gave or none, and else what the vertical says", () => {
    const byCode = { mode: "auto_approve", minScore: 90 } as const;
    expect(approvalOf(row)).toEqual({ ...byCode, isChosen: false, byCode });
    expect(approvalOf({ ...row, chosen_approval_mode: "review_after" })).toEqual({ mode: "review_after", minScore: null, isChosen: true, byCode });
    expect(approvalOf({ ...row, chosen_approval_mode: "auto_approve", chosen_auto_approve_min_score: 0 })).toMatchObject({ minScore: 0, isChosen: true });
  });

  it("is a person wherever the word is none that is known, as it is for a run", () => {
    expect(approvalOf({ ...row, approval_mode: "manual" })).toMatchObject({ mode: "needs_human_approve" });
  });

  it.effect("is chosen for one factory, and put back, and for none that there is not", () => Effect.gen(function* () {
    const { db, definitions } = setup();
    upsertFactory(db, declared);
    upsertFactory(db, { ...declared, id: "other" });
    chooseApproval(db, "news", { mode: "review_after", minScore: null });
    expect((yield* definitions.list()).map(({ id, ...rest }) => [id, approvalOf(rest).mode])).toEqual([["news", "review_after"], ["other", "auto_approve"]]);
    chooseApproval(db, "news", undefined);
    expect(yield* definitions.find("news")).toEqual({ ...declared, ...notDeclared });
    expect(chooseApproval(db, "nobody", undefined)).toBe(false);
  }));
});

it.effect("lists every factory but Factorify's own by id, and finds one by exactly its id", () => Effect.gen(function* () {
  const { db, definitions } = setup();
  expect(yield* definitions.list()).toEqual([]);
  for (const id of ["b", ...BUILT_IN_FACTORIES, "a_", "é", "ab"]) upsertFactory(db, { ...declared, id });
  expect((yield* definitions.list()).map(({ id }) => id)).toEqual(["a_", "ab", "b", "é"]);
  for (const id of BUILT_IN_FACTORIES) expect(chooseApproval(db, id, { mode: "review_after", minScore: null })).toBe(false);
  expect((yield* definitions.find("a_"))?.id).toBe("a_");
  expect(yield* definitions.find("a%")).toBeUndefined();
}));
