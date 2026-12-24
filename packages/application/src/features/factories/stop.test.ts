import { noteChange, tryAgainWith } from "@domains/factories";
import { BUILT_IN_FACTORIES } from "@domains/factory-runs/api";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { SystemDiagnosisSchema } from "../../platform/schemas-diagnosis";
import { execute, failureCode } from "../../platform/testing";
import { failed, later, t, useWorkflowTest } from "../../workflows/run-workflow/testing";
import { stopFactoryFor, startFactoryFor } from "../../workflows/factory-stops";
import { getFactory, listFactories, startFactory, stopFactory } from "./use-cases";

useWorkflowTest();

const stop = (reason?: string) => stopFactory.run(t.deps, { factoryId: "fac", ...(reason === undefined ? {} : { reason }) });
const start = () => startFactory.run(t.deps, { factoryId: "fac" });
const stoppedOf = (id: string) => listFactories.run(t.deps, {}).pipe(Effect.map(({ factories }) => factories.find((each) => each.id === id)?.stopped));
const findings = (runId: string) =>
  execute(t.deps, "runs.diagnose", { runId }).pipe(Effect.map(({ output }) => output));
const test = <A, E>(name: string, body: () => Effect.Effect<A, E>) => it(name, () => Effect.runPromise(Effect.suspend(body)));
const supervisor = { by: "supervisor", runId: "look-1" } as const;

describe("a factory that a person stops", () => {
  // @spec INV-DISPATCH-095
  test("has none of its queued runs given out until it is started, and holds up no other factory's", () => Effect.gen(function* () {
    yield* t.push("first");
    yield* t.push("other", "auto");
    yield* stop("The captions are wrong");
    expect((yield* t.claim())?.id).toBe("other");
    expect(yield* t.claim()).toBeNull();
    // Work can still be queued.
    yield* t.push("second");
    expect(yield* t.claim()).toBeNull();

    yield* start();
    expect((yield* t.claim())?.id).toBe("first");
    expect((yield* t.claim())?.id).toBe("second");
  }));

  // @spec INV-DISPATCH-095
  test("lets the runs go on that a worker has, and keeps the ones that were put down", () => Effect.gen(function* () {
    const underWay = yield* t.begin("under-way");
    const asleep = yield* t.begin("asleep");
    yield* asleep.ask({ kind: "timer", name: "nap", durationMs: 1000 });
    yield* asleep.waitFor("nap");
    yield* stop();
    yield* underWay.step("polish");
    expect(yield* underWay.finish()).toBe("passed");
    later(2000);
    yield* t.deps.workflow.wakeDueClocks({ now: new Date().toISOString() });
    expect(t.runRow("asleep").status).toBe("queued");
    expect(yield* t.claim()).toBeNull();
    yield* start();
    expect((yield* t.claim())?.id).toBe("asleep");
  }));

  test("says that it is stopped, why and since when, and its queued runs do as well", () => Effect.gen(function* () {
    expect(yield* stoppedOf("fac")).toBeNull();
    yield* t.push("r1");
    expect(yield* stop("The captions are wrong")).toMatchObject({ ok: true, factoryId: "fac", stopped: { by: "operator", reason: "The captions are wrong", at: new Date().toISOString() } });
    expect(yield* stoppedOf("fac")).toMatchObject({ by: "operator", reason: "The captions are wrong" });
    expect(yield* stoppedOf("auto")).toBeNull();
    expect((yield* getFactory.run(t.deps, { factoryId: "fac" })).stopped).toMatchObject({ reason: "The captions are wrong" });
    later(5 * 60_000);
    expect(yield* findings("r1")).toMatchObject({
      findings: [
        {
          code: "factory_stopped",
          text: "Its factory was stopped by a person 5 minutes ago: The captions are wrong.",
          todo: "Start it again: pnpm factorify cp factories.start --factoryId fac",
        },
      ],
    });
    const { checks } = yield* execute(t.deps, "admin.diagnose", {}).pipe(Effect.flatMap(({ output }) => Schema.decodeUnknownEffect(SystemDiagnosisSchema)(output)));
    expect(checks.find(({ code }) => code === "factory_stopped")?.text).toBe('The factory "fac" was stopped by a person 5 minutes ago: The captions are wrong.');
    expect(yield* start()).toEqual({ ok: true, factoryId: "fac" });
    expect(yield* stoppedOf("fac")).toBeNull();
  }));

  test("needs no reason, and is on record with who did what", () => Effect.gen(function* () {
    // Entries of one instant come in any order.
    later(1000);
    yield* stop();
    later(1000);
    yield* start();
    const recorded = yield* t.deps.auditLog.page({ limit: 2 });
    expect(recorded.slice(0, 2).map(({ actor, action, resource_type, resource_id }) => [actor, action, resource_type, resource_id])).toEqual([
      ["operator", "factory.started", "factory", "fac"],
      ["operator", "factory.stopped", "factory", "fac"],
    ]);
    const events = t.db.raw.prepare(`SELECT event_type, factory_id, actor FROM factory_events WHERE event_type LIKE 'factory_st%' ORDER BY rowid`).all();
    expect(events.map((event) => ({ ...event }))).toEqual([
      { event_type: "factory_stopped", factory_id: "fac", actor: "operator" },
      { event_type: "factory_started", factory_id: "fac", actor: "operator" },
    ]);
  }));

  test("is one that people work with, and starting one that runs is a conflict", () => Effect.gen(function* () {
    for (const factoryId of ["nobody", ...BUILT_IN_FACTORIES]) {
      expect(yield* failureCode(stopFactory.run(t.deps, { factoryId })), factoryId).toBe("not_found");
      expect(yield* failureCode(startFactory.run(t.deps, { factoryId })), factoryId).toBe("not_found");
    }
    expect(yield* failureCode(start())).toBe("conflict");
  }));
});

describe("a factory that its supervisor stops", () => {
  const change = (changed: string) => noteChange(t.db.orm, "fac", changed);
  const stopIt = (reason: string) => stopFactoryFor(t.deps, { factoryId: "fac", reason, ...supervisor });
  const startIt = () => startFactoryFor(t.deps, { factoryId: "fac", ...supervisor });
  /** Why it may not be started. */
  const refusal = () => startIt().pipe(Effect.flip, Effect.map(({ code, message }) => `${code}: ${message}`));

  // @spec INV-DISPATCH-096
  test("is started again by it, but not once a person has stopped it", () => Effect.gen(function* () {
    yield* t.push("r1");
    yield* stopIt("An answer is given away early");
    expect(yield* t.claim()).toBeNull();
    expect(yield* stoppedOf("fac")).toMatchObject({ by: "supervisor", reason: "An answer is given away early" });
    yield* startIt();
    expect(yield* stoppedOf("fac")).toBeNull();

    yield* stopIt("Again");
    yield* stop("Not tonight");
    expect(yield* refusal()).toBe('conflict: A person stopped the factory "fac", so only a person starts it again');
    expect(yield* t.claim()).toBeNull();
    yield* start();
    expect((yield* t.claim())?.id).toBe("r1");
  }));

  // @spec INV-DISPATCH-097
  // @spec INV-DISPATCH-098
  test("is started again after a change only once a run that was made again with it came out well", () => Effect.gen(function* () {
    yield* t.push("faulty");
    yield* t.push("next");
    yield* stopIt("The captions are wrong");
    change("The captions are split at their pauses");
    expect(yield* refusal()).toContain("nothing shows yet that the change holds");

    // Only the run that is made again is given to a worker.
    tryAgainWith(t.db.orm, "fac", "faulty");
    expect(yield* refusal()).toContain('Run "faulty" is still being made again with the change (queued)');
    const again = yield* t.take("faulty");
    expect(yield* t.claim()).toBeNull();
    yield* again.step("polish");
    expect(yield* again.finish()).toBe("passed");

    // Entries of one instant come in any order.
    later(1000);
    expect(yield* startIt()).toMatchObject({ changed: "The captions are split at their pauses", trialRunId: "faulty" });
    expect((yield* t.claim())?.id).toBe("next");
    const [entry] = yield* t.deps.auditLog.page({ limit: 1 });
    expect(entry).toMatchObject({ action: "factory.started", actor: "supervisor" });
    expect(entry?.detail_json).toContain("The captions are split at their pauses");
  }));

  test("stays stopped when the run that was made again went wrong once more", () => Effect.gen(function* () {
    yield* t.push("faulty");
    yield* stopIt("The captions are wrong");
    change("The captions are split at their pauses");
    tryAgainWith(t.db.orm, "fac", "faulty");
    const again = yield* t.take("faulty");
    yield* again.finish(failed("No captions at all"));
    expect(yield* refusal()).toContain('Run "faulty", which was made again with the change, ended failed');
    // A person needs no proof.
    yield* start();
    expect(yield* stoppedOf("fac")).toBeNull();
  }));
});
