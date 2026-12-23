import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { run } from "@factorify/testing/testing";
import { decodeUseCaseInput } from "../use-case";
import { claimForW1, openQueuedRunTestDeps } from "../run-workflow/testing";
import { execute, failureCode, type UseCaseTestDeps } from "./testing";
import { sendRunSignal } from "./workflow-signals";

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

describe("workflow signal use cases", () => {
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
  it("times out a waiting signal when its run completes, then refuses sends with conflict", async () => {
    const testDeps = await setup();
    const { db, deps } = testDeps;
    await run(claimForW1(deps));
    await run(execute(deps, "workers.askWait", { workerId: "w1", runId: "run_root", attempt: 1, wait: { kind: "signal", name: "go" } }));
    expect(signalStatuses(testDeps)).toEqual([["go", "waiting"]]);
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
    expect(signalStatuses(testDeps)).toEqual([
      ["go", "timed_out"],
      ["note", "delivered"],
    ]);
    db.raw.close();
  });
});
