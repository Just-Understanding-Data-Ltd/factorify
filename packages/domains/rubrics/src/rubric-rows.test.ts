import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { openTestDb } from "@factorify/testing/testing";
import { criteriaOf, makeRubrics, upsertRubric } from "./rubric-rows";
import { rubrics } from "./schema";

it.effect("lists the rubrics by id, each as its vertical last declared it", () => Effect.gen(function* () {
  const { db } = openTestDb(rubrics);
  const { list } = makeRubrics(db);
  expect(yield* list()).toEqual([]);
  const short = { id: "short", name: "Short", version: "1", pass_threshold: 72.5, criteria_json: "[]", updated_at: "then" };
  const clear = { ...short, id: "clear", pass_threshold: 0 };
  upsertRubric(db, short);
  upsertRubric(db, clear);
  expect(yield* list()).toEqual([clear, short]);
  const changed = { id: "short", name: "Kürzer", version: "2", pass_threshold: 90, criteria_json: `[{"id":"length"}]`, updated_at: "later" };
  upsertRubric(db, changed);
  expect(yield* list()).toEqual([clear, changed]);
}));

it("reads the criteria of a rubric, whichever way its vertical wrote them", () => {
  const written = [{ id: "true", label: "Every fact is true", weight: 3, hardBlocker: true }, { id: "clear", label: "Easy to follow" }, "Short"];
  expect(criteriaOf(JSON.stringify(written))).toEqual([{ id: "true", label: "Every fact is true", weight: 3, blocker: true }, { id: "clear", label: "Easy to follow" }, { label: "Short" }]);
  for (const other of [undefined, "", "{}", '[{"id":"length"}]']) expect(criteriaOf(other)).toEqual([]);
});
