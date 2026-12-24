/** The supervisor of a factory: how it stands and what a person does about it, and what it does itself through the worker that carries it out. */
import { findSupervisor, lastLooks, listLaunches, openStop, saveSupervisor, stopOf, supervisorOf } from "@domains/factories";
import { findRun, isTerminalRunStatus, liveEntries, pendingCancelRequest } from "@domains/factory-runs";
import { attempt, inTransaction } from "@factorify/runtime";
import { Array as Arr, Effect } from "effect";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import { cancelRunFor } from "../../workflows/cancel-run";
import { diagnoseRun } from "../../workflows/diagnosis/run-diagnosis";
import { findFactory } from "../../workflows/find-factory";
import * as held from "../../workflows/supervision/held";
import { attendFactory, noteAsk, SUPERVISION_DEPS, tellOfTurnedOff } from "../../workflows/supervision/launching";
import { NEWS_DEPS } from "../../workflows/supervision/news";
import * as contract from "./contract";

const LAUNCHES = 20;
/** More than any launch has looks, so that those of the ones that are shown are all there. */
const LOOKS = 200;

const READ_DEPS = ["db", "factoryDefinitions", "configStore", "dispatch", "workerRegistry", "instrumentation"] as const;
type ReadDeps = Pick<ControlPlaneDeps, (typeof READ_DEPS)[number]>;
type OperatorDeps = Pick<ControlPlaneDeps, (typeof SUPERVISION_DEPS)[number]>;

/** A factory that somebody looks after, or how it gets one. */
const findSupervised = (deps: Pick<ControlPlaneDeps, "factoryDefinitions">, factoryId: string) =>
  Effect.gen(function* () {
    const factory = yield* findFactory(deps, factoryId);
    return supervisorOf(factory) ?? (yield* refuse("bad_request", `Nobody looks after "${factoryId}". Add \`supervisor: { agent, every, prompt }\` to its definition and load it again`));
  });

/** A launch, as long as it is under way. */
const openLaunch = ({ orm }: ControlPlaneDeps["db"], launchId: string | null | undefined) => {
  const launch = launchId ? findRun(orm, launchId) : undefined;
  return launch && !isTerminalRunStatus(launch.status) ? launch : undefined;
};

const standingOf = (deps: ReadDeps, factoryId: string) =>
  Effect.gen(function* () {
    const { orm } = deps.db;
    const settings = supervisorOf(yield* findFactory(deps, factoryId)) ?? null;
    const { supervisor, stop, launches, looks, open, isEnding, goesOnAt } = yield* attempt("read how a supervisor stands", () => {
      const row = findSupervisor(orm, factoryId);
      const open = openLaunch(deps.db, row?.launch_id);
      return {
        supervisor: row,
        stop: openStop(orm, factoryId),
        launches: listLaunches(orm, factoryId, LAUNCHES),
        looks: Arr.groupBy(Arr.reverse(lastLooks(orm, factoryId, LOOKS)), ({ launchId }) => launchId),
        open,
        goesOnAt: open?.status === "sleeping" ? liveEntries(orm, open.id).find(({ awaited }) => awaited === 1)?.wake_at : undefined,
        isEnding: open !== undefined && pendingCancelRequest(orm, open.id) !== undefined,
      };
    });
    const doing = open ? (yield* diagnoseRun(deps, open)).findings.map(({ text }) => text).join(" ") : null;
    const isOn = supervisor?.is_on ?? true;
    return {
      factoryId,
      settings,
      isOn,
      nextLookAt: goesOnAt ?? (settings !== null && isOn ? (supervisor?.next_look_at ?? null) : null),
      notStarted: supervisor?.not_started ?? null,
      doing,
      isEnding,
      stopped: stop ? stopOf(stop) : null,
      launches: launches.map(({ id: runId, status, createdAt, updatedAt, costMillicents }) => ({
        runId,
        status,
        startedAt: createdAt,
        endedAt: isTerminalRunStatus(status) ? updatedAt : null,
        costMillicents,
        looks: (looks[runId] ?? []).map(({ until: at, found }) => ({ at, found })),
      })),
    };
  });

/** What was asked for is done at once, and not when the control plane next looks round. */
const attended = (deps: OperatorDeps, factoryId: string) => Effect.andThen(attendFactory(deps, factoryId, new Date()), standingOf(deps, factoryId));

/** End the launch that is under way, if there is one. */
const endOpen = (deps: OperatorDeps, factoryId: string, reason: string | undefined) =>
  Effect.gen(function* () {
    const open = yield* attempt("get", () => openLaunch(deps.db, findSupervisor(deps.db.orm, factoryId)?.launch_id));
    if (open === undefined) return false;
    yield* cancelRunFor(deps, { runId: open.id, actor: "operator", reason, resourceType: "run" });
    return true;
  });

export const getSupervisor = useCase({
  ...contract.getSupervisor,
  deps: READ_DEPS,
  run: (deps, { factoryId }) => standingOf(deps, factoryId),
});

export const lookNow = useCase({
  ...contract.lookNow,
  deps: SUPERVISION_DEPS,
  run: (deps, { factoryId, message = "" }) =>
    Effect.gen(function* () {
      yield* findSupervised(deps, factoryId);
      // It may never have been seen, when it is new.
      yield* attendFactory(deps, factoryId, new Date());
      const said = message.trim();
      yield* noteAsk(deps, factoryId, said, new Date());
      yield* deps.auditLog.record({ actor: "operator", action: "supervisor.asked", resourceType: "factory", resourceId: factoryId, detail: said === "" ? {} : { message: said } });
      return yield* attended(deps, factoryId);
    }),
});

export const endLaunch = useCase({
  ...contract.endLaunch,
  deps: SUPERVISION_DEPS,
  run: (deps, { factoryId, reason }) =>
    Effect.gen(function* () {
      yield* findFactory(deps, factoryId);
      if (!(yield* endOpen(deps, factoryId, reason?.trim() || undefined))) return yield* refuse("conflict", `The supervisor of "${factoryId}" is not at work`);
      return yield* attended(deps, factoryId);
    }),
});

export const turnSupervisor = useCase({
  ...contract.turnSupervisor,
  deps: SUPERVISION_DEPS,
  run: (deps, { factoryId, on }) =>
    Effect.gen(function* () {
      yield* findSupervised(deps, factoryId);
      const now = new Date();
      yield* attendFactory(deps, factoryId, now);
      const isChanged = yield* inTransaction(deps.db.orm, (tx) => {
        const supervisor = findSupervisor(tx, factoryId);
        if (!supervisor || supervisor.is_on === on) return false;
        saveSupervisor(tx, { ...supervisor, is_on: on, ...(on ? { next_look_at: now.toISOString() } : {}), not_started: null, updated_at: now.toISOString() });
        return true;
      });
      if (isChanged) {
        yield* deps.auditLog.record({ actor: "operator", action: on ? "supervisor.turned_on" : "supervisor.turned_off", resourceType: "factory", resourceId: factoryId });
        yield* deps.instrumentation.emit({ eventType: "supervisor_updated", actor: "operator", factoryId, payload: { on } });
        deps.bus.emit("supervisor.updated", { factoryId });
      }
      // One that was at work is told of when it has ended.
      if (!on && !(yield* endOpen(deps, factoryId, "The supervisor was turned off")) && isChanged) yield* tellOfTurnedOff(deps, factoryId);
      return yield* attended(deps, factoryId);
    }),
});

const NOTICE_DEPS = ["db", "alerts", "bus", "notifier", "configStore"] as const;
const ACT_DEPS = [...NOTICE_DEPS, "auditLog", "instrumentation"] as const;
const done = Effect.as({ ok: true as const });

export const readNews = useCase({
  ...contract.readNews,
  deps: NEWS_DEPS,
  run: (deps, claimed) => held.newsFor(deps, claimed),
});

export const readRun = useCase({
  ...contract.readRun,
  deps: ["db", "annotations", "runReviews", "runArtifacts"],
  run: (deps, { run, ...claimed }) => held.runFor(deps, claimed, run),
});

export const stopSupervised = useCase({
  ...contract.stopSupervised,
  deps: ACT_DEPS,
  run: (deps, { reason, ...claimed }) => Effect.map(held.stopAsSupervisor(deps, claimed, reason), (stopped) => ({ ok: true as const, ...stopped })),
});

export const startSupervised = useCase({
  ...contract.startSupervised,
  deps: ACT_DEPS,
  run: (deps, claimed) => done(held.startAsSupervisor(deps, claimed)),
});

export const recordChange = useCase({
  ...contract.recordChange,
  deps: [...ACT_DEPS, "factoryDefinitions"],
  run: (deps, { changeId, changed, commit, ...claimed }) => Effect.map(held.recordChange(deps, claimed, { changeId, changed, commit }), (counted) => ({ ok: true as const, ...counted })),
});

export const makeRunAgain = useCase({
  ...contract.makeRunAgain,
  deps: ACT_DEPS,
  run: (deps, { run, fromStep, note, ...claimed }) => done(held.makeAgain(deps, claimed, { run, fromStep, note })),
});

export const tellPerson = useCase({
  ...contract.tellPerson,
  deps: NOTICE_DEPS,
  run: (deps, { title, detail, needsThem, ...claimed }) => done(held.tellPerson(deps, claimed, { title, detail, needsThem })),
});

export const supervisorUseCases = [getSupervisor, lookNow, endLaunch, turnSupervisor, readNews, readRun, stopSupervised, startSupervised, recordChange, makeRunAgain, tellPerson] as const;
