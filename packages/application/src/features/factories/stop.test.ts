import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { SystemDiagnosisSchema } from "../../platform/schemas-diagnosis";
import { execute, failureCode } from "../../platform/testing";
import { later, t, useWorkflowTest } from "../../workflows/run-workflow/testing";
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
    for (const factoryId of ["nobody", PROPOSAL_FACTORY_ID]) {
      expect(yield* failureCode(stopFactory.run(t.deps, { factoryId })), factoryId).toBe("not_found");
      expect(yield* failureCode(startFactory.run(t.deps, { factoryId })), factoryId).toBe("not_found");
    }
    expect(yield* failureCode(start())).toBe("conflict");
  }));
});

describe("a factory that its supervisor stops", () => {
  // @spec INV-DISPATCH-096
  test("is started again by it, but not once a person has stopped it", () => Effect.gen(function* () {
    yield* t.push("r1");
    yield* stopFactoryFor(t.deps, { factoryId: "fac", reason: "An answer is given away early", ...supervisor });
    expect(yield* t.claim()).toBeNull();
    expect(yield* stoppedOf("fac")).toMatchObject({ by: "supervisor", reason: "An answer is given away early" });
    yield* startFactoryFor(t.deps, { factoryId: "fac", changed: "The answer comes last", ...supervisor });
    expect(yield* stoppedOf("fac")).toBeNull();

    yield* stopFactoryFor(t.deps, { factoryId: "fac", reason: "Again", ...supervisor });
    yield* stop("Not tonight");
    expect(yield* failureCode(startFactoryFor(t.deps, { factoryId: "fac", changed: "Fixed", ...supervisor }))).toBe("conflict");
    expect(yield* t.claim()).toBeNull();
    yield* start();
    expect((yield* t.claim())?.id).toBe("r1");
  }));
});
