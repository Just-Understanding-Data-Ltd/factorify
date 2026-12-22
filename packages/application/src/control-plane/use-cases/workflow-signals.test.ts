import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "@tx-agent-kit/testing/testing";
import { decodeUseCaseInput } from "../use-case";
import { claimForW1, openQueuedRunTestDeps } from "../run-workflow/testing";
import { execute, failureCode, type UseCaseTestDeps } from "./testing";
import { awaitRunSignal, sendRunSignal } from "./workflow-signals";

const setup = () => run(openQueuedRunTestDeps("run_root"));

/** Decode the input as every adapter does, then send. */
const send = (deps: UseCaseTestDeps["deps"], raw: object) =>
  decodeUseCaseInput(sendRunSignal.id, sendRunSignal.input, { runId: "run_root", ...raw }).pipe(
    Effect.flatMap((input) => sendRunSignal.run(deps, input)),
  );

const signalEvents = (testDeps: UseCaseTestDeps) =>
  testDeps.db.raw
    .prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'workflow_signal_sent'`)
    .get()?.["n"];

const signalStatuses = (testDeps: UseCaseTestDeps) =>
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
    await run(claimForW1(deps));
    for (const n of [1, 2, 3]) {
      await run(send(deps, { signalName: "step", payloadJson: JSON.stringify({ n }) }));
    }
    const order: Array<string> = [];
    for (let i = 0; i < 3; i += 1) {
      const out = await run(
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
    const first = await run(send(deps, { signalName: "tweak", payloadJson: '{"v":1}', requestId: "req-1" }));
    expect(first.duplicate).toBe(false);
    for (let i = 0; i < 3; i += 1) {
      const retry = await run(send(deps, { signalName: "tweak", payloadJson: '{"v":2}', requestId: "req-1" }));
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
    expect(await run(failureCode(send(deps, { signalName: "big", payloadJson: payloadOfBytes(65_537) })))).toBe(
      "payload_too_large",
    );
    expect(auditFor("run_root")).not.toContain("workflow.signal.sent");
    expect(signalEvents(testDeps)).toBe(0);
    expect(await run(failureCode(send(deps, { signalName: "big", payloadJson: payloadOfBytes(65_536) })))).toBe(
      "succeeded",
    );
    db.raw.close();
  });

  // @spec INV-DUR-011
  it("times out a worker's waiting signal when its run completes, then refuses sends and awaits with conflict", async () => {
    const testDeps = await setup();
    const { db, deps } = testDeps;
    await run(claimForW1(deps));
    const waiter = await run(
      execute(deps, "signals.await", { runId: "run_root", signalName: "go", workerId: "w1", attempt: 1 }),
    );
    expect(waiter.output).toMatchObject({ status: "waiting" });
    await run(send(deps, { signalName: "note" }));
    await run(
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

    expect(await run(failureCode(send(deps, { signalName: "go" })))).toBe("conflict");
    expect(
      await run(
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
      run(failureCode(execute(deps, "signals.await", { runId: "run_root", signalName: "go", workerId, attempt })));
    await run(send(deps, { signalName: "go", payloadJson: '{"n":1}' }));

    // Queued: no worker holds the run yet.
    expect(await awaitAs("w1", 0)).toBe("conflict");
    await run(claimForW1(deps));
    expect(await awaitAs("w2", 1)).toBe("conflict");
    expect(await awaitAs("w1", 0)).toBe("conflict");
    expect(await awaitAs("w1", 2)).toBe("conflict");
    expect(signalStatuses(testDeps)).toEqual([["go", "delivered"]]);

    const held = await run(
      execute(deps, "signals.await", { runId: "run_root", signalName: "go", workerId: "w1", attempt: 1 }),
    );
    expect(held.output).toMatchObject({ status: "resolved", signal: { payload_json: '{"n":1}' } });
    expect(signalStatuses(testDeps)).toEqual([["go", "consumed"]]);

    // A lease that lapsed and went back to the queue is no longer held.
    db.raw.prepare(`UPDATE factory_runs SET status = 'queued', leased_by_worker = NULL WHERE id = 'run_root'`).run();
    await run(send(deps, { signalName: "go", payloadJson: '{"n":2}' }));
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
    await run(claimForW1(deps));
    await run(send(deps, { signalName: "go", payloadJson: '{"n":1}' }));
    db.raw.prepare(`UPDATE factory_runs SET lease_expires_at = ? WHERE id = 'run_root'`).run(new Date(Date.now() - 1000).toISOString());

    expect(
      await run(
        failureCode(execute(deps, "signals.await", { runId: "run_root", signalName: "go", workerId: "w1", attempt: 1 })),
      ),
    ).toBe("conflict");
    expect(signalStatuses(testDeps)).toEqual([["go", "delivered"]]);
    db.raw.close();
  });
});
