/**
 * When the supervisor of a factory is started, and what is done when it has ended. Each start is a run of a factory of
 * Factorify's own, called a launch, and goes on with the conversation of the one before it. The control plane looks at
 * every factory that has a supervisor a few times a minute: it starts one that is due and has something to look at,
 * leaves one alone that is at work, and tells people when one ended and left something for them to do.
 */
import { runsWithConversation } from "@domains/agents";
import { waitsForYou } from "@domains/audit";
import {
  factoriesWithLaunch,
  type FactoryRow,
  type FactoryStopRow,
  findSupervisor,
  isAskOpen,
  lastLooks,
  listLaunches,
  lookedUntil,
  openStop,
  saveSupervisor,
  type SupervisorRow,
  supervisorOf,
  trialOf,
} from "@domains/factories";
import {
  appendFactoryEvent,
  cancelRunInTransaction,
  type FactoryEventEnvelope,
  type FactoryRunRow,
  findRun,
  findRunRow,
  isMade,
  isTerminalRunStatus,
  makeFactoryEventEnvelope,
  type Span,
  wakeEarly,
} from "@domains/factory-runs";
import { attempt, type ControlPlaneError, inTransaction } from "@factorify/runtime";
import { everyMs, type SupervisorSettings } from "@factorify/sdk/factory-settings";
import { supervisorPlugin } from "@factorify/supervisor";
import { codeCapability, type LaunchInput, type News, SUPERVISOR_FACTORY_ID, SUPERVISOR_QUEUE_ID } from "@factorify/supervisor/launch";
import { Cause, Effect } from "effect";
import type { Finding } from "../../platform/schemas-diagnosis";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { duration, oneLine, sentence, START_WORKER } from "../../platform/words";
import { announceBuiltInRun, type BuiltIn, insertBuiltInRun } from "../built-in-run";
import { closingOf } from "../closing";
import { diagnoseRun } from "../diagnosis/run-diagnosis";
import { LEFT_STOPPED } from "../factory-stops";
import { type Notice, notify } from "../notify";
import { MESSAGE } from "./held";
import { NEWS_DEPS, newsOf, trialInLine } from "./news";
import { workersWithCode } from "./workers";

export const SUPERVISION_DEPS = [...NEWS_DEPS, "factoryDefinitions", "alerts", "notifier", "auditLog", "bus"] as const;
type Deps = Pick<ControlPlaneDeps, (typeof SUPERVISION_DEPS)[number]>;

/** Whoever does something here that no person asked for. */
const ITSELF = "system:supervisor";

/** All supervisors share one queue. Each works for one factory at a time, so it needs no limit of its own. */
const LAUNCHES: BuiltIn = { plugin: supervisorPlugin, factoryId: SUPERVISOR_FACTORY_ID, queueId: SUPERVISOR_QUEUE_ID, maxConcurrency: 100, prefix: "run_look" };

/** So many launches are searched for a conversation that goes on. */
const RECENT_LAUNCHES = 20;
/** Runs that wait or are under way for this many times `every`, while nobody looked, are worth a look themselves. */
const STILL_AFTER = 4;
/** What keeps a launch in line for this long is told, and so is what keeps a run there that a supervisor sent back. */
const HELD_UP_MS = 15 * 60_000;

const HOUR = 60;
const DAY = 24 * HOUR;
/** For something that is told once and never again. */
const ONCE = 3650 * DAY;

/** Whether it was a person who ended a run, and neither a worker, the run above it nor the control plane itself. */
const isPerson = (actor: string): boolean => !/^(system|worker|run):/.test(actor);

interface Ending {
  readonly by: "person" | "failure" | "itself";
  readonly at: string;
  /** Empty when a person did not say. */
  readonly why: string;
}

/** How a launch ended that did not come to its own end. */
const endingOf = (deps: Deps, run: FactoryRunRow): Effect.Effect<Ending, ControlPlaneError> =>
  Effect.map(closingOf(deps, run), ({ at, who, why = "" }) => {
    if (run.status === "failed") return { by: "failure", at, why: oneLine(run.last_error ?? "it did not say why") };
    if (run.status === "timed_out") return { by: "failure", at, why: "it ran out of time" };
    return { by: isPerson(who) ? "person" : who === ITSELF ? "itself" : "failure", at, why };
  });

/** The first time after now, when the times are `every` apart and one of them was `due`. */
const nextAfter = (due: number, every: number, now: number): string => new Date(due + every * (Math.floor((now - due) / every) + 1)).toISOString();
const from = (now: Date, ms: number): string => new Date(now.getTime() + ms).toISOString();

interface Looked {
  readonly factoryId: string;
  /** What people call it. */
  readonly name: string;
  readonly settings: SupervisorSettings | undefined;
}

/** When it looks next, for the end of a sentence that people may read after they have turned it off. */
const nextLook = ({ settings }: Looked, { is_on, next_look_at }: SupervisorRow, now: Date): string | undefined =>
  settings && is_on ? `in ${duration(Date.parse(next_look_at) - now.getTime())}, unless it is turned off` : undefined;

const DO_NOT_WAIT = "Start the factory yourself if you do not want to wait.";

/**
 * Say that a factory stays stopped after its supervisor, which had stopped it, went away. Nobody has to do anything when that
 * looks `again` by itself; otherwise the factory waits for a person.
 */
const tellStaysStopped = (
  deps: Deps,
  { factoryId, name }: Pick<Looked, "factoryId" | "name">,
  { reason }: FactoryStopRow,
  { how, again, runId, key }: { readonly how: string; readonly again?: string | undefined; readonly runId?: string; readonly key: string },
) =>
  notify(deps, {
    factoryId,
    runId,
    kind: LEFT_STOPPED,
    title: `"${name}" stays stopped`,
    detail: `Its supervisor had stopped it (${reason}), and ${how}. ${again ? `It looks again ${again}. ${DO_NOT_WAIT}` : "Nobody looks after it now, so start the factory yourself once that is put right."}`,
    needsYou: again === undefined,
    once: { key, minutes: ONCE },
  });

/**
 * Tell people what a launch that has ended leaves them. The keys name the launch or the stop, so a control plane that
 * ends between telling it and noting it tells nothing twice.
 */
const tellOfEnd = (deps: Deps, looked: Looked, supervisor: SupervisorRow, { run, ending }: { readonly run: FactoryRunRow; readonly ending: Ending | undefined }, now: Date) =>
  Effect.gen(function* () {
    const { factoryId, name } = looked;
    const stop = yield* attempt("get", () => openStop(deps.db.orm, factoryId));
    const left = stop?.stopped_by === "supervisor" ? stop : undefined;
    const again = nextLook(looked, supervisor, now);
    const about = { factoryId, runId: run.id };
    if (ending?.by === "failure") {
      yield* notify(deps, {
        ...about,
        kind: "supervisor_failed",
        title: `The supervisor of "${name}" broke off`,
        detail: `${sentence(ending.why)}${left ? " The factory is stopped meanwhile." : ""}${again ? ` It is started again ${again}.` : ""}`,
        needsYou: true,
        // That the factory is stopped as well is something else to tell than that nobody looks after it.
        once: { key: `supervisor_failed:${left?.id ?? factoryId}`, minutes: 12 * HOUR },
      });
      return;
    }
    if (!left) return;
    const staysStopped = (how: string) => tellStaysStopped(deps, looked, left, { how, again, runId: run.id, key: `supervisor_ended:${run.id}` });
    if (ending) {
      yield* staysStopped("was ended before it was done");
      return;
    }
    const told = (yield* deps.alerts.list({ factoryId })).some((alert) => alert.kind === MESSAGE && alert.run_id === run.id && alert.needs_you === 1);
    if (told) return;
    const trial = yield* attempt("get", () => trialOf(deps.db.orm, left));
    if (trial && !isMade(trial)) {
      yield* staysStopped(`run "${trial.runId}" is still being made again to show whether that is put right`);
      return;
    }
    yield* notify(deps, {
      ...about,
      kind: LEFT_STOPPED,
      title: `"${name}" is stopped and needs you`,
      detail: `Its supervisor stopped it and leaves it stopped: ${sentence(left.reason)}`,
      needsYou: true,
      once: { key: `supervisor_left_stopped:${left.id}`, minutes: ONCE },
    });
  });

/** Say that a factory which its supervisor had stopped waits for a person from now on, as that supervisor was turned off while it was away. */
export const tellOfTurnedOff = (deps: Deps, factoryId: string) =>
  Effect.gen(function* () {
    const stop = yield* attempt("get", () => openStop(deps.db.orm, factoryId));
    if (stop?.stopped_by !== "supervisor") return;
    if ((yield* deps.alerts.list({ factoryId })).some((alert) => alert.kind === LEFT_STOPPED && waitsForYou(alert))) return;
    const name = (yield* deps.factoryDefinitions.find(factoryId))?.name ?? factoryId;
    yield* tellStaysStopped(deps, { factoryId, name }, stop, { how: "was turned off", key: `supervisor_turned_off:${stop.id}` });
  });

/** Deal with the end of a launch, if it has ended, and answer how the supervisor stands then. */
const settle = (deps: Deps, looked: Looked, supervisor: SupervisorRow, now: Date): Effect.Effect<SupervisorRow, ControlPlaneError> =>
  Effect.gen(function* () {
    const { launch_id: launchId } = supervisor;
    if (launchId === null) return supervisor;
    const run = yield* attempt("get", () => findRunRow(deps.db.orm, launchId));
    if (run && !isTerminalRunStatus(run.status)) return supervisor;
    const ending = run && run.status !== "passed" ? yield* endingOf(deps, run) : undefined;
    // Whoever ends it wants it to be away for a while, and not to be back the next minute.
    const next = ending?.by === "person" && looked.settings ? { next_look_at: from(now, everyMs(looked.settings.every)) } : {};
    const settled: SupervisorRow = { ...supervisor, ...next, launch_id: null, updated_at: now.toISOString() };
    if (run) yield* tellOfEnd(deps, looked, settled, { run, ending }, now);
    const isSaved = yield* inTransaction(deps.db.orm, (tx) => {
      if (findSupervisor(tx, supervisor.factory_id)?.launch_id !== launchId) return false;
      saveSupervisor(tx, settled);
      return true;
    });
    if (isSaved) deps.bus.emit("supervisor.updated", { factoryId: looked.factoryId });
    return isSaved ? settled : supervisor;
  });

/** How a run stands that is still being made. Whether the one made again is among those that the news names says nothing: they are only some. */
const NOT_MADE_YET: ReadonlyArray<string> = ["queued", "running", "sleeping", "paused"];

/** Why there is nothing to look at, or undefined when there is. */
const whyNothingToLookAt = ({ made, remarks, queued, underWay, stopped }: News, { since, until }: Span, every: number): string | undefined => {
  if (made.length > 0 || remarks.length > 0) return undefined;
  // While it keeps the factory stopped itself, only the run that it sent back is to get on.
  const { madeAgain } = stopped?.by === "you" ? stopped : {};
  const isTried = madeAgain !== undefined && NOT_MADE_YET.includes(madeAgain.status);
  const isWaiting = stopped ? isTried : queued + underWay.length > 0;
  if (isWaiting && Date.parse(until) - Date.parse(since) >= STILL_AFTER * every) return undefined;
  return stopped ? "The factory is stopped, and nothing is new" : "Nothing is new since the last look";
};

/** Start it, in the caller's transaction. */
const launch = (deps: Pick<Deps, "db">, { id: factoryId, name: factoryName }: FactoryRow, supervisor: SupervisorSettings, cutShort: LaunchInput["cutShort"], now: Date) => {
  const { orm } = deps.db;
  const at = now.toISOString();
  const recent = listLaunches(orm, factoryId, RECENT_LAUNCHES, at).map(({ id }) => id);
  const talked = runsWithConversation(orm, recent);
  // An agent that keeps no conversation of its own has no name for one, and is told what was said in the last look.
  const [last] = lastLooks(orm, factoryId, 1, at);
  const goesOnFrom = recent.find((id) => talked.has(id) || id === last?.launchId);
  const input: LaunchInput = { factoryId, factoryName, supervisor, ...(goesOnFrom === undefined ? {} : { goesOnFrom }), ...(cutShort ? { cutShort } : {}) };
  return insertBuiltInRun(deps.db, LAUNCHES, { title: `Look after ${factoryName}`, input, requiredCapabilities: [codeCapability(factoryId)], now });
};

/** How the last launch ended when it was cut short, which the next one is told. */
const lastCutShort = (deps: Deps, factoryId: string, now: Date): Effect.Effect<LaunchInput["cutShort"], ControlPlaneError> =>
  Effect.gen(function* () {
    const last = yield* attempt("get", () => {
      const [newest] = listLaunches(deps.db.orm, factoryId, 1, now.toISOString());
      return newest && findRunRow(deps.db.orm, newest.id);
    });
    if (last === undefined || last.status === "passed" || !isTerminalRunStatus(last.status)) return undefined;
    const { by, at, why } = yield* endingOf(deps, last);
    return { by: by === "person" ? "person" : "failure", at, why };
  });

interface HeldUp extends Pick<Notice, "runId" | "kind" | "title"> {
  readonly detail: (waited: string) => string;
  readonly key: string;
}

const inWords = (findings: ReadonlyArray<Finding>): string => findings.map(({ text, todo }) => (todo === undefined ? text : `${text} ${todo}`)).join(" ");

/**
 * Tell people what keeps a run in line for long that a supervisor needs: the one that it sent back, or its own launch.
 * Once for each time, however long it goes on, as when the code of the factory is gone.
 */
const tellWhenHeldUp = (deps: Deps, { factoryId, name }: Looked, launched: ReturnType<typeof findRun>, now: Date) =>
  Effect.gen(function* () {
    const tell = (since: string, { detail, key, ...notice }: HeldUp) => {
      const waited = now.getTime() - Date.parse(since);
      return waited < HELD_UP_MS ? Effect.void : notify(deps, { factoryId, ...notice, detail: detail(duration(waited)), needsYou: true, once: { key, minutes: ONCE } });
    };

    const trial = yield* trialInLine(deps, factoryId);
    // What is over by itself, or only a matter of its turn, needs nobody.
    const inItsWay = trial?.findings.filter(({ todo, until }) => todo !== undefined && until === undefined) ?? [];
    if (trial && inItsWay.length > 0) {
      const { id: runId, updated_at: since } = trial.run;
      yield* tell(since, {
        runId,
        kind: LEFT_STOPPED,
        title: `"${name}" stays stopped for want of a worker`,
        detail: (waited) => `Its supervisor had run "${runId}" made again to see whether all is well, and no worker has taken that up for ${waited}. ${inWords(inItsWay)}`,
        key: `supervisor_untried:${runId}:${since}`,
      });
    }

    if (launched?.status !== "queued") return;
    const { id: runId, updated_at: since } = launched;
    if (workersWithCode(deps.db.orm, factoryId).length === 0) {
      yield* tell(since, {
        runId,
        kind: "supervisor_waits",
        title: `Nobody looks after "${name}"`,
        detail: (waited) =>
          `Its supervisor has waited for ${waited}, because no online worker has the code of "${factoryId}". If one is running, its log says why that code did not load. Otherwise start one: ${START_WORKER}`,
        key: `supervisor_waits:${runId}:${since}`,
      });
      return;
    }
    const stop = yield* attempt("get", () => openStop(deps.db.orm, factoryId));
    if (stop?.stopped_by !== "supervisor") return;
    const { findings } = yield* diagnoseRun(deps, launched);
    if (findings.some(({ code }) => code === "next_in_line")) return;
    // One whose agent has no room asks again every few minutes, and is put back in line each time.
    yield* tell(findings.find(({ code }) => code === "provider_full" || code === "provider_at_reserve")?.since ?? since, {
      runId,
      kind: LEFT_STOPPED,
      title: `"${name}" stays stopped, because its supervisor cannot go on`,
      detail: (waited) => `Its supervisor had stopped it (${stop.reason}), and has not been able to go on for ${waited}. ${inWords(findings)} ${DO_NOT_WAIT}`,
      key: `supervisor_held_up:${stop.id}:${runId}`,
    });
  });

/** Whether somebody else changed how a supervisor stands since it was read. */
const isChanged = (now: SupervisorRow | undefined, before: SupervisorRow | undefined): boolean =>
  now?.launch_id !== before?.launch_id || now?.next_look_at !== before?.next_look_at || now?.is_on !== before?.is_on;

/** End a launch that nobody wants any more, without a person having asked. */
const endOrphan = (deps: Deps, runId: string, now: Date) =>
  Effect.gen(function* () {
    const { events } = yield* inTransaction(deps.db.orm, (tx) =>
      cancelRunInTransaction(tx, { runId, actor: ITSELF, reason: "The code of the factory names no supervisor any more", at: now.toISOString() }),
    );
    for (const event of events) deps.instrumentation.announce(event);
  });

/** Look after the supervisor of one factory: settle what has ended, start it when it is due, and wake it when somebody asks for it. */
export const attendFactory = (deps: Deps, factoryId: string, now: Date): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const { orm } = deps.db;
    const factory = yield* deps.factoryDefinitions.find(factoryId);
    const settings = factory && supervisorOf(factory);
    const looked: Looked = { factoryId, name: factory?.name ?? factoryId, settings };
    const stored = yield* attempt("get", () => findSupervisor(orm, factoryId));
    const before = stored && (yield* settle(deps, looked, stored, now));
    const openLaunch = before?.launch_id ?? null;
    if (!factory || !settings) {
      if (openLaunch !== null) yield* endOrphan(deps, openLaunch, now);
      return;
    }

    const at = now.toISOString();
    const every = everyMs(settings.every);
    // What happens at this very instant is new to it.
    const justNow = from(now, -1);
    // A clock that was ahead may have dated any of its times. None of them holds it up once that is put right.
    const current: SupervisorRow = before
      ? { ...before, first_seen_at: before.first_seen_at < justNow ? before.first_seen_at : justNow }
      : { factory_id: factoryId, is_on: true, first_seen_at: justNow, next_look_at: from(now, every), launch_id: null, not_started: null, updated_at: at };
    // A shorter `every` counts at once.
    const due = Math.min(Date.parse(current.next_look_at), now.getTime() + every);
    const { span, isAsked, open } = yield* attempt("get", () => {
      const of: Span = { since: lookedUntil(orm, factoryId, at) ?? current.first_seen_at, until: at };
      return { span: of, isAsked: isAskOpen(orm, factoryId, of), open: openLaunch === null ? undefined : findRun(orm, openLaunch) };
    });
    const isTime = current.is_on && now.getTime() >= due;
    const next_look_at = isTime ? nextAfter(due, every, now.getTime()) : new Date(due).toISOString();

    yield* tellWhenHeldUp(deps, looked, open, now);
    const isIdle = open === undefined && (isTime || isAsked);
    const cutShort = isIdle ? yield* lastCutShort(deps, factoryId, now) : undefined;
    const whyNot = isIdle && !isAsked && !cutShort ? whyNothingToLookAt(yield* newsOf(deps, factoryId, span), span, every) : undefined;
    const isWoken = isAsked && open?.status === "sleeping";
    const not_started = isTime || isIdle ? (whyNot ?? null) : current.not_started;
    if (before && !isIdle && !isWoken && next_look_at === before.next_look_at && not_started === before.not_started) return;

    const done = yield* inTransaction(orm, (tx) => {
      if (isChanged(findSupervisor(tx, factoryId), before)) return undefined;
      const events: ReadonlyArray<FactoryEventEnvelope> = isWoken ? wakeEarly(tx, open.id, { actor: "operator", reason: "supervisor_asked", at }) : [];
      const started = isIdle && whyNot === undefined ? launch(deps, factory, settings, cutShort, now) : undefined;
      saveSupervisor(tx, { ...current, next_look_at, not_started, launch_id: started?.runId ?? current.launch_id, updated_at: at });
      return { events, started };
    });
    if (!done) return;
    for (const event of done.events) deps.instrumentation.announce(event);
    if (done.started) {
      const actor = isAsked ? "operator" : ITSELF;
      yield* deps.auditLog.record({ actor, action: "supervisor.launched", resourceType: "factory", resourceId: factoryId, detail: { runId: done.started.runId } });
      yield* announceBuiltInRun(deps, LAUNCHES, { ...done.started, actor, targetFactoryId: factoryId });
    }
    deps.bus.emit("supervisor.updated", { factoryId });
  });

/** Look after every supervisor. What goes wrong with one factory's keeps no other from being started. */
export const superviseFactories = (deps: Deps, now: Date): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const supervised = (yield* deps.factoryDefinitions.list()).filter((factory) => supervisorOf(factory) !== undefined).map(({ id }) => id);
    const launched = yield* attempt("all", () => factoriesWithLaunch(deps.db.orm));
    yield* Effect.forEach(
      new Set([...supervised, ...launched]),
      (factoryId) => attendFactory(deps, factoryId, now).pipe(Effect.catchCause((cause) => Effect.logWarning(`Could not look after the supervisor of "${factoryId}"`, Cause.pretty(cause)))),
      { discard: true },
    );
  });

/** Note that a person wants a factory looked at, with what they say to its supervisor. */
export const noteAsk = (deps: Pick<Deps, "db" | "instrumentation">, factoryId: string, message: string, now: Date) =>
  Effect.gen(function* () {
    const { event } = yield* inTransaction(deps.db.orm, (tx) =>
      appendFactoryEvent(tx, makeFactoryEventEnvelope({ eventType: "supervisor_asked", actor: "operator", factoryId, occurredAt: now.toISOString(), payload: message === "" ? {} : { message } })),
    );
    deps.instrumentation.announce(event);
  });
