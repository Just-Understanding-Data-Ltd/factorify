/** Stopping a factory and starting it again, whoever does it: on record, and announced to open pages. */
import { startFactory, type StopActor, stopFactory, stopOf } from "@domains/factories";
import { inTransaction, refuse } from "@factorify/runtime";
import { Effect } from "effect";
import type { ControlPlaneDeps } from "../platform/use-case";

type Deps = Pick<ControlPlaneDeps, "db" | "auditLog" | "instrumentation" | "bus">;

/** Who did it, and with which run when that was its supervisor. */
const byWhom = (actor: StopActor) => (actor.by === "supervisor" ? { by: actor.by, runId: actor.runId } : { by: actor.by });

const onRecord = (deps: Deps, change: "stopped" | "started", factoryId: string, actor: StopActor, words: { readonly reason?: string; readonly changed?: string | null }) =>
  Effect.gen(function* () {
    const detail = { ...words, ...(actor.by === "supervisor" ? { supervisorRunId: actor.runId } : {}) };
    yield* deps.auditLog.record({ actor: actor.by, action: `factory.${change}`, resourceType: "factory", resourceId: factoryId, detail });
    yield* deps.instrumentation.emit({ eventType: `factory_${change}`, actor: actor.by, factoryId, payload: detail });
    deps.bus.emit(`factory.${change}`, { factoryId });
  });

/** Stop a factory, and answer the stop that it is in then: a person's stays theirs (INV-DISPATCH-096). */
export const stopFactoryFor = (deps: Deps, { factoryId, reason, ...actor }: StopActor & { readonly factoryId: string; readonly reason: string }) =>
  Effect.gen(function* () {
    const { stop } = yield* inTransaction(deps.db.orm, (tx) => stopFactory(tx, { factoryId, reason, at: new Date().toISOString(), ...byWhom(actor) }));
    if (stop.stopped_by === actor.by) yield* onRecord(deps, "stopped", factoryId, actor, { reason });
    return stopOf(stop);
  });

export const startFactoryFor = (deps: Deps, { factoryId, changed = null, ...actor }: StopActor & { readonly factoryId: string; readonly changed?: string | null }) =>
  Effect.gen(function* () {
    const out = yield* inTransaction(deps.db.orm, (tx) => startFactory(tx, { factoryId, changed, at: new Date().toISOString(), ...byWhom(actor) }));
    if ("refused" in out) {
      return yield* refuse("conflict", out.refused === "not_stopped" ? `The factory "${factoryId}" is not stopped` : `A person stopped the factory "${factoryId}", so only a person starts it again`);
    }
    yield* onRecord(deps, "started", factoryId, actor, { changed });
    return stopOf(out.started);
  });
