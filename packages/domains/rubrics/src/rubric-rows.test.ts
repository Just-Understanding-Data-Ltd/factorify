import { expect, it } from "vitest";
import { openTestDb, run } from "@factorify/testing/testing";
import { makeRubrics, upsertRubric } from "./rubric-rows";
import { rubrics } from "./schema";

it("lists the rubrics by id, each as its vertical last declared it", async () => {
  const { db } = openTestDb(rubrics);
  const { list } = makeRubrics(db);
  expect(await run(list())).toEqual([]);
  const short = { id: "short", name: "Short", version: "1", pass_threshold: 72.5, criteria_json: "[]", updated_at: "then" };
  const clear = { ...short, id: "clear", pass_threshold: 0 };
  upsertRubric(db, short);
  upsertRubric(db, clear);
  expect(await run(list())).toEqual([clear, short]);
  const changed = { id: "short", name: "Kürzer", version: "2", pass_threshold: 90, criteria_json: `[{"id":"length"}]`, updated_at: "later" };
  upsertRubric(db, changed);
  expect(await run(list())).toEqual([clear, changed]);
});
