import { expect, it, vi } from "vitest";
import { pacingOff } from "@domains/bandit-arms/testing";
import { ensureIntakeQueue, listQueues } from "@domains/queues";
import { queues } from "@domains/queues/schema";
import { factoryRuns } from "@domains/factory-runs/schema";
import { failureOf, openTestDb, run } from "@factorify/testing/testing";
import { factories, workflowSchedules } from "./schema";
import { makeWorkflowSchedules } from "./workflow-schedules";

/** A database with what a schedule is read with. Rubrics are of another domain, so theirs has only the columns that are read. */
const openSchedulesDb = () => {
  const opened = openTestDb(queues, factoryRuns, factories, workflowSchedules);
  opened.raw.exec("CREATE TABLE rubrics (id TEXT PRIMARY KEY, version TEXT, pass_threshold REAL, criteria_json TEXT)");
  return opened;
};

it("a schedule makes the queue it names as any other work does", async () => {
  const { db } = openSchedulesDb();
  await run(makeWorkflowSchedules(db, pacingOff).createSchedule({ name: "Nightly", factoryId: "f1", queueId: "a-schedule", cronExpr: "0 3 * * *" }));
  ensureIntakeQueue(db, { id: "b-other", updatedAt: "then" });
  const [scheduled, other] = listQueues(db).map((queue) => ({ ...queue, id: "", updated_at: "" }));
  expect(scheduled).toEqual(other);
});

it("a change to a schedule keeps what a firing wrote just before it", async () => {
  const { db, raw } = openSchedulesDb();
  const schedules = makeWorkflowSchedules(db, pacingOff);
  const { id } = await run(schedules.createSchedule({ name: "Nightly", factoryId: "f1", cronExpr: "0 3 * * *" }));
  const prepare = raw.prepare.bind(raw);
  const spy = vi.spyOn(raw, "prepare").mockImplementation((sql) => {
    if (sql === "begin immediate") raw.exec("UPDATE workflow_schedules SET next_run_at = '2099-01-01T03:00:00.000Z'");
    return prepare(sql);
  });
  await run(schedules.updateSchedule(id, { name: "Every night" }));
  spy.mockRestore();
  expect(await run(schedules.getSchedule(id))).toMatchObject({ name: "Every night", next_run_at: "2099-01-01T03:00:00.000Z" });
});

it("a schedule that moves to another factory lets go of a variant of the old one", async () => {
  const schedules = makeWorkflowSchedules(openSchedulesDb().db, pacingOff);
  const { id } = await run(schedules.createSchedule({ name: "Nightly", factoryId: "f1", armId: "a1", cronExpr: "0 3 * * *" }));
  expect(await run(schedules.updateSchedule(id, { factoryId: "f1", name: "Every night" }))).toMatchObject({ factory_id: "f1", arm_id: "a1" });
  expect(await run(schedules.updateSchedule(id, { factoryId: "f2" }))).toMatchObject({ factory_id: "f2", arm_id: "auto" });
  expect(await run(schedules.updateSchedule(id, { factoryId: "f3", armId: "a3" }))).toMatchObject({ factory_id: "f3", arm_id: "a3" });
});

it("a refused schedule leaves nothing behind", async () => {
  const { db } = openSchedulesDb();
  const schedules = makeWorkflowSchedules(db, pacingOff);
  const good = { id: "s1", name: "Nightly", factoryId: "f1", cronExpr: "0 3 * * *" };
  await run(schedules.createSchedule(good));
  const before = [db.select().from(workflowSchedules).all(), listQueues(db)];

  expect(await failureOf(schedules.createSchedule({ ...good, queueId: "q2" }))).toMatchObject({
    code: "conflict",
    message: "Already exists (workflow_schedules.id)",
  });
  expect(await failureOf(schedules.createSchedule({ ...good, name: " " }))).toMatchObject({ code: "bad_request", message: "name and factoryId are required" });
  expect(await failureOf(schedules.updateSchedule("s1", { cronExpr: "61 * * * *" }))).toMatchObject({ code: "bad_request" });
  for (const refused of [schedules.createSchedule({ ...good, id: "s3", cronExpr: "0 0 30 2 *" }), schedules.updateSchedule("s1", { cronExpr: "0 0 30 2 *" })]) {
    expect(await failureOf(refused)).toMatchObject({ code: "bad_request", message: '"0 0 30 2 *" names a day that never comes' });
  }
  expect(await failureOf(schedules.updateSchedule("s1", { payloadJson: "{" }))).toMatchObject({ code: "bad_request", message: 'payloadJson must be a JSON object that can be read, such as {"topic":"tea"}' });
  expect(await failureOf(schedules.updateSchedule("s2", {}))).toMatchObject({ code: "not_found", message: 'Schedule "s2" not found' });
  expect(await failureOf(schedules.triggerScheduleNow("s2"))).toMatchObject({ code: "not_found", message: 'Schedule "s2" not found' });
  expect([db.select().from(workflowSchedules).all(), listQueues(db)]).toEqual(before);
});
