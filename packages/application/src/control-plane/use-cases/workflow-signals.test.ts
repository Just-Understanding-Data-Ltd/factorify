import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeUseCaseInput } from "../use-case";
import { controlPlaneUseCases } from "./index";
import { openFactoryTestDeps } from "../run-workflow/testing";
import { failureCode } from "./testing";
import { awaitRunSignal, sendRunSignal } from "./workflow-signals";

// The use cases run on the exact production DDL (runMigrations), indexes included.
const setup = async () => {
  const testDeps = await Effect.runPromise(openFactoryTestDeps());
  const { deps } = testDeps;
  await Effect.runPromise(deps.execRepo.ensureQueue("default", "intake", 4));
  await Effect.runPromise(
    deps.queueAndon.pushBatch("default", {
      factoryId: "example-editorial",
      items: [{ runId: "run_root", title: "Root", payloadJson: "{}" }],
    }),
  );
  return testDeps;
};

/** Decode the input as every adapter does, then send. */
const send = (deps: Awaited<ReturnType<typeof setup>>["deps"], raw: object) =>
  decodeUseCaseInput(sendRunSignal.id, sendRunSignal.input, { runId: "run_root", ...raw }).pipe(
    Effect.flatMap((input) => sendRunSignal.run(deps, input)),
  );

const signalEvents = (testDeps: Awaited<ReturnType<typeof setup>>) =>
  testDeps.db.raw
    .prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'workflow_signal_sent'`)
    .get()?.["n"];

/** Run a use case by id through its full pipeline (precondition, input decoding, handler), as every adapter does. */
const execute = (deps: Awaited<ReturnType<typeof setup>>["deps"], id: string, raw: object) => {
  const useCase = controlPlaneUseCases.find((candidate) => candidate.id === id);
  if (!useCase) throw new Error(`No use case ${id}`);
  return useCase.execute(deps, raw);
};

/** Worker w1 claims run_root, which makes its attempt 1. */
const claimRoot = async (deps: Awaited<ReturnType<typeof setup>>["deps"]) => {
  await Effect.runPromise(execute(deps, "workers.register", { workerId: "w1", hostSlug: "studio", name: "Studio", capabilities: [], workflows: ["article@1"] }));
  await Effect.runPromise(execute(deps, "workers.claim", { workerId: "w1" }));
};

const signalStatuses = (testDeps: Awaited<ReturnType<typeof setup>>) =>
  testDeps.db.raw
    .prepare(`SELECT signal_name, status FROM workflow_signals WHERE run_id = 'run_root' ORDER BY rowid`)
    .all()
    .map((row) => [row["signal_name"], row["status"]]);

afterEach(() => {
  vi.useRealTimers();
});

describe("workflow signal use cases", () => {
  // @spec INV-DUR-012
  it("hands same-millisecond signals to the awaiting worker in the order they were sent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T09:00:00.000Z"));
    const { db, deps } = await setup();
    await claimRoot(deps);
    for (const n of [1, 2, 3]) {
      await Effect.runPromise(send(deps, { signalName: "step", payloadJson: JSON.stringify({ n }) }));
    }
    const order: Array<string> = [];
    for (let i = 0; i < 3; i += 1) {
      const out = await Effect.runPromise(
        awaitRunSignal.run(deps, { runId: "run_root", signalName: "step", workerId: "w1", attempt: 1 }),
      );
      order.push(out.signal.payload_json);
    }
    expect(order).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
    db.raw.close();
  });

  // @spec INV-DUR-013
  it("answers a retried request id with the first signal and records no second audit entry or event", async () => {
    const testDeps = await setup();
    const { db, deps, events, auditFor } = testDeps;
    const first = await Effect.runPromise(send(deps, { signalName: "tweak", payloadJson: '{"v":1}', requestId: "req-1" }));
    expect(first.duplicate).toBe(false);
    for (let i = 0; i < 3; i += 1) {
      const retry = await Effect.runPromise(send(deps, { signalName: "tweak", payloadJson: '{"v":2}', requestId: "req-1" }));
      expect(retry).toMatchObject({ ok: true, duplicate: true, signal: { id: first.signal.id, payload_json: '{"v":1}' } });
    }
    expect(auditFor("run_root").filter((action) => action === "workflow.signal.sent")).toHaveLength(1);
    expect(signalEvents(testDeps)).toBe(1);
    expect(events.filter((event) => event.type === "workflow.signal")).toHaveLength(1);
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM workflow_signals WHERE run_id = 'run_root'`).get()?.["n"]).toBe(1);
    db.raw.close();
  });

  // @spec INV-DUR-015
  it("refuses a payload over the configured 64 KiB with payload_too_large and stores nothing", async () => {
    const testDeps = await setup();
    const { db, deps, auditFor } = testDeps;
    const payloadOfBytes = (bytes: number) => JSON.stringify({ p: "x".repeat(bytes - 8) });
    expect(await Effect.runPromise(failureCode(send(deps, { signalName: "big", payloadJson: payloadOfBytes(65_537) })))).toBe(
      "payload_too_large",
    );
    expect(auditFor("run_root")).not.toContain("workflow.signal.sent");
    expect(signalEvents(testDeps)).toBe(0);
    expect(await Effect.runPromise(failureCode(send(deps, { signalName: "big", payloadJson: payloadOfBytes(65_536) })))).toBe(
      "succeeded",
    );
    db.raw.close();
  });

  // @spec INV-DUR-011
  it("times out a worker's waiting signal when its run completes, then refuses sends and awaits with conflict", async () => {
    const testDeps = await setup();
    const { db, deps } = testDeps;
    await claimRoot(deps);
    const waiter = await Effect.runPromise(
      execute(deps, "signals.await", { runId: "run_root", signalName: "go", workerId: "w1", attempt: 1 }),
    );
    expect(waiter.output).toMatchObject({ status: "waiting" });
    await Effect.runPromise(send(deps, { signalName: "note" }));
    await Effect.runPromise(
      execute(deps, "workers.complete", {
        workerId: "w1",
        runId: "run_root",
        stageId: "script",
        attempt: 1,
        ok: true,
        durationMs: 5,
        costMillicents: 0,
      }),
    );
    expect(db.raw.prepare(`SELECT status FROM factory_runs WHERE id = 'run_root'`).get()?.["status"]).toBe("passed");
    expect(signalStatuses(testDeps)).toEqual([
      ["go", "timed_out"],
      ["note", "delivered"],
    ]);

    expect(await Effect.runPromise(failureCode(send(deps, { signalName: "go" })))).toBe("conflict");
    expect(
      await Effect.runPromise(
        failureCode(execute(deps, "signals.await", { runId: "run_root", signalName: "note", workerId: "w1", attempt: 1 })),
      ),
    ).toBe("conflict");
    expect(signalStatuses(testDeps)).toEqual([
      ["go", "timed_out"],
      ["note", "delivered"],
    ]);
    db.raw.close();
  });

  // @spec INV-DUR-014
  it("accepts an await only from the lease holder naming the current attempt, refusing others without consuming", async () => {
    const testDeps = await setup();
    const { db, deps } = testDeps;
    const awaitAs = (workerId: string, attempt: number) =>
      Effect.runPromise(failureCode(execute(deps, "signals.await", { runId: "run_root", signalName: "go", workerId, attempt })));
    await Effect.runPromise(send(deps, { signalName: "go", payloadJson: '{"n":1}' }));

    // Queued: no worker holds the run yet.
    expect(await awaitAs("w1", 0)).toBe("conflict");
    await claimRoot(deps);
    expect(await awaitAs("w2", 1)).toBe("conflict");
    expect(await awaitAs("w1", 0)).toBe("conflict");
    expect(await awaitAs("w1", 2)).toBe("conflict");
    expect(signalStatuses(testDeps)).toEqual([["go", "delivered"]]);

    const held = await Effect.runPromise(
      execute(deps, "signals.await", { runId: "run_root", signalName: "go", workerId: "w1", attempt: 1 }),
    );
    expect(held.output).toMatchObject({ status: "resolved", signal: { payload_json: '{"n":1}' } });
    expect(signalStatuses(testDeps)).toEqual([["go", "consumed"]]);

    // A lease that lapsed and went back to the queue is no longer held.
    db.raw.prepare(`UPDATE factory_runs SET status = 'queued', leased_by_worker = NULL WHERE id = 'run_root'`).run();
    await Effect.runPromise(send(deps, { signalName: "go", payloadJson: '{"n":2}' }));
    expect(await awaitAs("w1", 1)).toBe("conflict");
    expect(signalStatuses(testDeps)).toEqual([
      ["go", "consumed"],
      ["go", "delivered"],
    ]);
    db.raw.close();
  });

  // @spec INV-DUR-014
  it("refuses an await from the holder once its lease has expired, before the reaper runs, leaving the signal for the next attempt", async () => {
    const testDeps = await setup();
    const { db, deps } = testDeps;
    await claimRoot(deps);
    await Effect.runPromise(send(deps, { signalName: "go", payloadJson: '{"n":1}' }));
    db.raw.prepare(`UPDATE factory_runs SET lease_expires_at = ? WHERE id = 'run_root'`).run(new Date(Date.now() - 1000).toISOString());

    expect(
      await Effect.runPromise(
        failureCode(execute(deps, "signals.await", { runId: "run_root", signalName: "go", workerId: "w1", attempt: 1 })),
      ),
    ).toBe("conflict");
    expect(signalStatuses(testDeps)).toEqual([["go", "delivered"]]);
    db.raw.close();
  });
});
