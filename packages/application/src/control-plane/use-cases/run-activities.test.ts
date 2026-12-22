import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig } from "@tx-agent-kit/config";
import { run } from "@tx-agent-kit/testing/testing";
import { queueRules } from "../queue-limit";
import { recordRunActivity } from "./runs";
import { claimForW1, openQueuedRunTestDeps, registerArticleWorker } from "../run-workflow/testing";
import { failureCode, type UseCaseTestDeps } from "./testing";

const ActivityRows = Schema.Array(
  Schema.Struct({ id: Schema.String, status: Schema.String, worker_id: Schema.NullOr(Schema.String), attempt: Schema.Number }),
);

/** Workers w1 and w2 are registered; w1 holds attempt 1 of run_a. */
const setup = async () => {
  const testDeps = await run(openQueuedRunTestDeps("run_a"));
  expect(await run(claimForW1(testDeps.deps))).toMatchObject({ id: "run_a", attempts: 1 });
  await run(registerArticleWorker(testDeps.deps, "w2"));
  return testDeps;
};

const record = (deps: UseCaseTestDeps["deps"], raw: object) =>
  recordRunActivity.execute(deps, {
    runId: "run_a",
    stageId: "script",
    activityName: "write",
    status: "running",
    ...raw,
  });

const workerActivities = (db: UseCaseTestDeps["db"]) =>
  Schema.decodeUnknownSync(ActivityRows)(
    db.raw
      .prepare(`SELECT id, status, worker_id, attempt FROM run_activities WHERE run_id = 'run_a' AND activity_kind != 'attempt' ORDER BY rowid`)
      .all(),
  );

describe("worker activity writes", () => {
  // @spec INV-DUR-028
  it("accepts an activity only from the worker holding the run's lease for the attempt it names", async () => {
    const { db, deps } = await setup();
    expect(await run(failureCode(record(deps, { workerId: "w1", attempt: 1, activityId: "act_1" })))).toBe("succeeded");

    // Another worker, or the holder naming an attempt that is not the current one, is a conflict.
    expect(await run(failureCode(record(deps, { workerId: "w2", attempt: 1 })))).toBe("conflict");
    expect(await run(failureCode(record(deps, { workerId: "w1", attempt: 2 })))).toBe("conflict");
    expect(
      await run(failureCode(record(deps, { workerId: "w2", attempt: 1, activityId: "act_1", status: "failed" }))),
    ).toBe("conflict");
    expect(workerActivities(db)).toEqual([{ id: "act_1", status: "running", worker_id: "w1", attempt: 1 }]);
    db.raw.close();
  });

  // @spec INV-DUR-028
  it("refuses the stale attempt once the run's lease has moved to the next attempt", async () => {
    const { db, deps } = await setup();
    await run(deps.execRepo.deregisterWorker("w1", { ...defaultFactorifyConfig.retry, initialIntervalSec: 0 }, new Date()));
    const second = await run(
      deps.execRepo.claimNextRun("w2", { leaseTtlSec: 90, dailySpendCapMillicents: null, queueRules: queueRules(defaultFactorifyConfig), now: new Date() }),
    );
    expect(second.claimed?.job).toMatchObject({ id: "run_a", attempts: 2 });

    expect(await run(failureCode(record(deps, { workerId: "w1", attempt: 1 })))).toBe("conflict");
    expect(await run(failureCode(record(deps, { workerId: "w2", attempt: 1 })))).toBe("conflict");
    expect(await run(failureCode(record(deps, { workerId: "w2", attempt: 2 })))).toBe("succeeded");
    expect(workerActivities(db).map((activity) => [activity.worker_id, activity.attempt])).toEqual([["w2", 2]]);
    db.raw.close();
  });

  // @spec INV-DUR-028
  it("refuses the holder once its lease has expired, even before the reaper releases the run", async () => {
    const { db, deps } = await setup();
    expect(await run(failureCode(record(deps, { workerId: "w1", attempt: 1, activityId: "act_1" })))).toBe("succeeded");
    db.raw.prepare(`UPDATE factory_runs SET lease_expires_at = ? WHERE id = 'run_a'`).run(new Date(Date.now() - 1000).toISOString());

    expect(await run(failureCode(record(deps, { workerId: "w1", attempt: 1 })))).toBe("conflict");
    expect(
      await run(failureCode(record(deps, { workerId: "w1", attempt: 1, activityId: "act_1", status: "completed" }))),
    ).toBe("conflict");
    expect(workerActivities(db)).toEqual([{ id: "act_1", status: "running", worker_id: "w1", attempt: 1 }]);
    db.raw.close();
  });
});
