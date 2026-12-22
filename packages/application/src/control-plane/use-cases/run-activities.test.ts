import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig } from "@tx-agent-kit/config";
import { recordRunActivity } from "./runs";
import { openFactoryTestDeps } from "../run-workflow/testing";
import { failureCode } from "./testing";

// Activity writes from workers, run through the use case's full pipeline against the exact
// production DDL.

const ActivityRows = Schema.Array(
  Schema.Struct({ id: Schema.String, status: Schema.String, worker_id: Schema.NullOr(Schema.String), attempt: Schema.Number }),
);

/** Workers w1 and w2 are registered; w1 holds attempt 1 of run_a. */
const setup = async () => {
  const testDeps = await Effect.runPromise(openFactoryTestDeps());
  const { deps } = testDeps;
  await Effect.runPromise(deps.execRepo.ensureQueue("default", "intake", 4));
  await Effect.runPromise(
    deps.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId: "run_a", title: "A", payloadJson: "{}" }] }),
  );
  for (const workerId of ["w1", "w2"]) {
    await Effect.runPromise(deps.workerRegistry.register({ workerId, hostSlug: "studio", name: workerId, capabilities: [], workflows: ["article@1"] }));
  }
  const claimed = await Effect.runPromise(
    deps.execRepo.claimNextRun("w1", { leaseTtlSec: 90, dailySpendCapMillicents: null, now: new Date() }),
  );
  expect(claimed?.job).toMatchObject({ id: "run_a", attempts: 1 });
  return testDeps;
};

const record = (deps: Awaited<ReturnType<typeof setup>>["deps"], raw: object) =>
  recordRunActivity.execute(deps, {
    runId: "run_a",
    stageId: "script",
    activityName: "write",
    status: "running",
    ...raw,
  });

const workerActivities = (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  Schema.decodeUnknownSync(ActivityRows)(
    db.raw
      .prepare(`SELECT id, status, worker_id, attempt FROM run_activities WHERE run_id = 'run_a' AND activity_kind != 'attempt' ORDER BY rowid`)
      .all(),
  );

describe("worker activity writes", () => {
  // @spec INV-DUR-028
  it("accepts an activity only from the worker holding the run's lease for the attempt it names", async () => {
    const { db, deps } = await setup();
    expect(await Effect.runPromise(failureCode(record(deps, { workerId: "w1", attempt: 1, activityId: "act_1" })))).toBe("succeeded");

    // Another worker, or the holder naming an attempt that is not the current one, is a conflict.
    expect(await Effect.runPromise(failureCode(record(deps, { workerId: "w2", attempt: 1 })))).toBe("conflict");
    expect(await Effect.runPromise(failureCode(record(deps, { workerId: "w1", attempt: 2 })))).toBe("conflict");
    expect(
      await Effect.runPromise(failureCode(record(deps, { workerId: "w2", attempt: 1, activityId: "act_1", status: "failed" }))),
    ).toBe("conflict");
    expect(workerActivities(db)).toEqual([{ id: "act_1", status: "running", worker_id: "w1", attempt: 1 }]);
    db.raw.close();
  });

  // @spec INV-DUR-028
  it("refuses the stale attempt once the run's lease has moved to the next attempt", async () => {
    const { db, deps } = await setup();
    await Effect.runPromise(deps.execRepo.deregisterWorker("w1", { ...defaultFactorifyConfig.retry, initialIntervalSec: 0 }, new Date()));
    const second = await Effect.runPromise(
      deps.execRepo.claimNextRun("w2", { leaseTtlSec: 90, dailySpendCapMillicents: null, now: new Date() }),
    );
    expect(second?.job).toMatchObject({ id: "run_a", attempts: 2 });

    expect(await Effect.runPromise(failureCode(record(deps, { workerId: "w1", attempt: 1 })))).toBe("conflict");
    expect(await Effect.runPromise(failureCode(record(deps, { workerId: "w2", attempt: 1 })))).toBe("conflict");
    expect(await Effect.runPromise(failureCode(record(deps, { workerId: "w2", attempt: 2 })))).toBe("succeeded");
    expect(workerActivities(db).map((activity) => [activity.worker_id, activity.attempt])).toEqual([["w2", 2]]);
    db.raw.close();
  });

  // @spec INV-DUR-028
  it("refuses the holder once its lease has expired, even before the reaper releases the run", async () => {
    const { db, deps } = await setup();
    expect(await Effect.runPromise(failureCode(record(deps, { workerId: "w1", attempt: 1, activityId: "act_1" })))).toBe("succeeded");
    db.raw.prepare(`UPDATE factory_runs SET lease_expires_at = ? WHERE id = 'run_a'`).run(new Date(Date.now() - 1000).toISOString());

    expect(await Effect.runPromise(failureCode(record(deps, { workerId: "w1", attempt: 1 })))).toBe("conflict");
    expect(
      await Effect.runPromise(failureCode(record(deps, { workerId: "w1", attempt: 1, activityId: "act_1", status: "completed" }))),
    ).toBe("conflict");
    expect(workerActivities(db)).toEqual([{ id: "act_1", status: "running", worker_id: "w1", attempt: 1 }]);
    db.raw.close();
  });
});
