import { expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { pacingOff } from "@domains/bandit-arms/testing";
import { ensureIntakeQueue, listQueues } from "@domains/queues";
import { queues } from "@domains/queues/schema";
import { factoryRuns } from "@domains/factory-runs/schema";
import { openTestDb } from "@factorify/testing/testing";
import { factories, workflowSchedules } from "./schema";
import { makeWorkflowSchedules } from "./workflow-schedules";

/** A database with what a schedule is read with. Rubrics are of another domain, so theirs has only the columns that are read. */
const openSchedulesDb = () => {
  const opened = openTestDb(queues, factoryRuns, factories, workflowSchedules);
  opened.raw.exec("CREATE TABLE rubrics (id TEXT PRIMARY KEY, version TEXT, pass_threshold REAL, criteria_json TEXT)");
  return opened;
};

it.effect("a schedule makes the queue it names as any other work does", () => Effect.gen(function* () {
  const { db } = openSchedulesDb();
  yield* makeWorkflowSchedules(db, pacingOff).createSchedule({ name: "Nightly", factoryId: "f1", queueId: "a-schedule", cronExpr: "0 3 * * *" });
  ensureIntakeQueue(db, { id: "b-other", updatedAt: "then" });
  const [scheduled, other] = listQueues(db).map((queue) => ({ ...queue, id: "", updated_at: "" }));
  expect(scheduled).toEqual(other);
}));

it.effect("a change to a schedule keeps what a firing wrote just before it", () => Effect.gen(function* () {
  const { db, raw } = openSchedulesDb();
  const schedules = makeWorkflowSchedules(db, pacingOff);
  const { id } = yield* schedules.createSchedule({ name: "Nightly", factoryId: "f1", cronExpr: "0 3 * * *" });
  const prepare = raw.prepare.bind(raw);
  const spy = vi.spyOn(raw, "prepare").mockImplementation((sql) => {
    if (sql === "begin immediate") raw.exec("UPDATE workflow_schedules SET next_run_at = '2099-01-01T03:00:00.000Z'");
    return prepare(sql);
  });
  yield* schedules.updateSchedule(id, { name: "Every night" });
  spy.mockRestore();
  expect(yield* schedules.getSchedule(id)).toMatchObject({ name: "Every night", next_run_at: "2099-01-01T03:00:00.000Z" });
}));

it.effect("a schedule that moves to another factory lets go of an arm of the old one", () => Effect.gen(function* () {
  const schedules = makeWorkflowSchedules(openSchedulesDb().db, pacingOff);
  const { id } = yield* schedules.createSchedule({ name: "Nightly", factoryId: "f1", armId: "a1", cronExpr: "0 3 * * *" });
  expect(yield* schedules.updateSchedule(id, { factoryId: "f1", name: "Every night" })).toMatchObject({ factory_id: "f1", arm_id: "a1" });
  expect(yield* schedules.updateSchedule(id, { factoryId: "f2" })).toMatchObject({ factory_id: "f2", arm_id: "auto" });
  expect(yield* schedules.updateSchedule(id, { factoryId: "f3", armId: "a3" })).toMatchObject({ factory_id: "f3", arm_id: "a3" });
}));

it.effect("a refused schedule leaves nothing behind", () => Effect.gen(function* () {
  const { db } = openSchedulesDb();
  const schedules = makeWorkflowSchedules(db, pacingOff);
  const good = { id: "s1", name: "Nightly", factoryId: "f1", cronExpr: "0 3 * * *" };
  yield* schedules.createSchedule(good);
  const before = [db.select().from(workflowSchedules).all(), listQueues(db)];

  expect(yield* Effect.flip(schedules.createSchedule({ ...good, queueId: "q2" }))).toMatchObject({
    code: "conflict",
    message: "Already exists (workflow_schedules.id)",
  });
  expect(yield* Effect.flip(schedules.createSchedule({ ...good, name: " " }))).toMatchObject({ code: "bad_request", message: "name and factoryId are required" });
  expect(yield* Effect.flip(schedules.updateSchedule("s1", { cronExpr: "61 * * * *" }))).toMatchObject({ code: "bad_request" });
  for (const refused of [schedules.createSchedule({ ...good, id: "s3", cronExpr: "0 0 30 2 *" }), schedules.updateSchedule("s1", { cronExpr: "0 0 30 2 *" })]) {
    expect(yield* Effect.flip(refused)).toMatchObject({ code: "bad_request", message: '"0 0 30 2 *" names a day that never comes' });
  }
  expect(yield* Effect.flip(schedules.updateSchedule("s1", { payloadJson: "{" }))).toMatchObject({ code: "bad_request", message: 'payloadJson must be a JSON object that can be read, such as {"topic":"tea"}' });
  expect(yield* Effect.flip(schedules.updateSchedule("s2", {}))).toMatchObject({ code: "not_found", message: 'Schedule "s2" not found' });
  expect(yield* Effect.flip(schedules.triggerScheduleNow("s2"))).toMatchObject({ code: "not_found", message: 'Schedule "s2" not found' });
  expect([db.select().from(workflowSchedules).all(), listQueues(db)]).toEqual(before);
}));
