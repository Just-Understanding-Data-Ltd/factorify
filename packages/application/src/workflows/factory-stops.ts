/** Stopping a factory and starting it again, whoever does it: on record, and announced to open pages. */
import { startFactory, type StartRefusal, type StopActor, stopFactory, stopOf } from "@domains/factories";
import { inTransaction, refuse } from "@factorify/runtime";
import { Effect } from "effect";
import type { ControlPlaneDeps } from "../platform/use-case";

type Deps = Pick<ControlPlaneDeps, "db" | "auditLog" | "instrumentation" | "bus">;

/** The kind of notification that says a factory is stopped and stays so. */
export const LEFT_STOPPED = "supervisor_left_stopped";

/** Who did it, and with which run when that was its supervisor. */
const byWhom = (actor: StopActor) => (actor.by === "supervisor" ? { by: actor.by, runId: actor.runId } : { by: actor.by });

const onRecord = (deps: Deps, change: "stopped" | "started", factoryId: string, actor: StopActor, words: { readonly reason?: string; readonly changed?: string | null }) =>
  Effect.gen(function* () {
    const detail = { ...words, ...(actor.by === "supervisor" ? { supervisorRunId: actor.runId } : {}) };
    yield* deps.auditLog.record({ actor: actor.by, action: `factory.${change}`, resourceType: "factory", resourceId: factoryId, detail });
    yield* deps.instrumentation.emit({ eventType: `factory_${change}`, actor: actor.by, factoryId, payload: detail });
    deps.bus.emit(`factory.${change}`, { factoryId });
  });

/** Stop a factory, and answer the stop that it is in then, and whether that is a new one: a person's stays theirs (INV-DISPATCH-096). */
export const stopFactoryFor = (deps: Deps, { factoryId, reason, ...actor }: StopActor & { readonly factoryId: string; readonly reason: string }) =>
  Effect.gen(function* () {
    const { isNew, stop } = yield* inTransaction(deps.db.orm, (tx) => stopFactory(tx, { factoryId, reason, at: new Date().toISOString(), ...byWhom(actor) }));
    if (stop.stopped_by === actor.by) yield* onRecord(deps, "stopped", factoryId, actor, { reason });
    return { isNew, stop: stopOf(stop) };
  });

/** Why a factory stays stopped, in words for whoever wanted to start it. */
const whyNot = (factoryId: string, refusal: StartRefusal): string => {
  switch (refusal.refused) {
    case "not_stopped":
      return `The factory "${factoryId}" is not stopped`;
    case "stopped_by_person":
      return `A person stopped the factory "${factoryId}", so only a person starts it again`;
    case "not_tried":
      return `The code of "${factoryId}" was changed, and nothing shows yet that the change holds. Have a run that went wrong made again first, and see what comes of it`;
    case "still_tried":
      return `Run "${refusal.trial.runId}" is still being made again with the change (${refusal.trial.status}). See what comes of it before you start the factory`;
    case "did_not_hold":
      return `Run "${refusal.trial.runId}", which was made again with the change, ended ${refusal.trial.status}. The change does not hold yet, so the factory stays stopped`;
  }
};

/** Start a factory again, which is what its notifications of being stopped ask for. Its supervisor does so only with proof that what it changed holds (INV-DISPATCH-097). */
export const startFactoryFor = (deps: Deps & Pick<ControlPlaneDeps, "alerts">, { factoryId, ...actor }: StopActor & { readonly factoryId: string }) =>
  Effect.gen(function* () {
    const out = yield* inTransaction(deps.db.orm, (tx) => startFactory(tx, { factoryId, at: new Date().toISOString(), ...actor }));
    if ("refused" in out) return yield* refuse("conflict", whyNot(factoryId, out));
    yield* onRecord(deps, "started", factoryId, actor, { changed: out.started.changed });
    if ((yield* deps.alerts.settle({ factoryId, kind: LEFT_STOPPED })) > 0) deps.bus.emit("notification.read", {});
    return stopOf(out.started);
  });
