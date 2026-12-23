import { expect, it } from "vitest";
import { ensureIntakeQueue, listQueues } from "@domains/queues";
import { queues } from "@domains/queues/schema";
import { factoryRuns } from "@domains/factory-runs/schema";
import { openTestDb, run } from "@factorify/testing/testing";
import { workflowSchedules } from "./schema";
import { makeWorkflowSchedules } from "./workflow-schedules";

it("a schedule makes the queue it names as any other work does", async () => {
  const { db } = openTestDb(queues, factoryRuns, workflowSchedules);
  await run(makeWorkflowSchedules(db).createSchedule({ name: "Nightly", factoryId: "f1", queueId: "a-schedule", cronExpr: "0 3 * * *" }));
  ensureIntakeQueue(db, { id: "b-other", updatedAt: "then" });
  const [scheduled, other] = listQueues(db).map((queue) => ({ ...queue, id: "", updated_at: "" }));
  expect(scheduled).toEqual(other);
});
