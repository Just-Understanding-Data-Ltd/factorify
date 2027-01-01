/** Factorify's services as the control plane sees them: what they run, what they hold, and whether they are back. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { counted } from "@factorify/application/control-plane/schemas";
import { CONTROL_PLANE_DEFAULTS } from "@factorify/config";
import { supervisorIdOf, workerIdOf } from "@factorify/worker";
import { Effect, Option, Schedule } from "effect";
import { type CommandContext, refuse } from "../commands/command";
import { type ControlPlane, makeControlPlane, planeAddress } from "../control-plane";
import { findToken } from "../worker-start";
import type { Machine } from "./machine";
import { type Code, verticalsOf } from "./processes";
import type { KnownService, Service, ServiceManager } from "./services";

interface Served {
  /** What launchd or systemd calls the service. */
  readonly id: string;
  /** The checkout that it runs from. */
  readonly folder: string;
  /** The folder that it takes its verticals from. */
  readonly verticals: string;
  /** The control plane that it is, or that it works for. */
  readonly plane: ControlPlane;
}
interface RunningPlane extends Served {
  readonly role: "control-plane";
}
export interface RunningWorker extends Served {
  readonly role: "worker";
  /** What its control plane calls it. */
  readonly workerId: string;
}
export type Running = RunningPlane | RunningWorker;

const addressOf = ({ role, settings }: Code): string => {
  if (role === "worker") return planeAddress(settings);
  const bound = settings["FACTORIFY_BIND_HOST"] || CONTROL_PLANE_DEFAULTS.host;
  const host = bound === "0.0.0.0" || bound === "::" ? "127.0.0.1" : bound;
  return `http://${host.includes(":") ? `[${host}]` : host}:${settings["FACTORIFY_PORT"] || CONTROL_PLANE_DEFAULTS.port}`;
};

/** One name for an address that may be written in two ways. */
const sameName = (address: string): string => address.replace(/\/+$/, "").replace("//localhost", "//127.0.0.1");

/**
 * The services that are known to run Factorify, each with the control plane that speaks for it. That is asked
 * with the service's own tokens, and as the operator when a control plane on this machine, or the shell, has that token.
 */
export const runningOf = Effect.fnUntraced(function* (services: ReadonlyArray<KnownService>, { machine, env, plane, print }: Pick<CommandContext, "machine" | "env" | "plane" | "print">) {
  const known = services.flatMap(({ id, code }) => (code === undefined ? [] : [{ id, code, address: addressOf(code) }]));
  const operators = new Map([
    [sameName(plane.baseUrl), env["FACTORIFY_OPERATOR_TOKEN"]],
    ...known.flatMap(({ code: { role, settings }, address }) => (role === "control-plane" ? [[sameName(address), settings["FACTORIFY_OPERATOR_TOKEN"]] as const] : [])),
  ]);
  return yield* Effect.forEach(
    known,
    Effect.fnUntraced(function* ({ id, code: { role, folder, settings }, address }) {
      const token = yield* findToken(settings, print, machine.home);
      const served = { id, folder, verticals: verticalsOf(folder, settings), plane: makeControlPlane({ baseUrl: address, workerToken: token?.value ?? "", operatorToken: operators.get(sameName(address)) ?? "" }) };
      if (role === "control-plane") return { ...served, role } satisfies Running;
      const workerId = settings["FACTORIFY_WORKER_ID"] || workerIdOf(settings["FACTORIFY_HOST_SLUG"] || machine.host, settings["FACTORIFY_WORKER_NAME"]);
      return { ...served, role, workerId } satisfies Running;
    }),
  );
});

const rowOf = ({ plane, workerId }: RunningWorker) =>
  Effect.map(plane.ask(cp.workers.listWorkers, {}), ({ value }) => value.workers.find(({ worker_id }) => worker_id === workerId));

export interface Sign {
  /** Undefined when it does not say, as older ones do not. */
  readonly version: string | undefined;
  readonly status: string;
  /** When a worker was last heard from. */
  readonly at: string | undefined;
}

/** What is heard of a service now. Undefined for a worker that its control plane does not have. */
export const signOf = (running: Running) =>
  running.role === "worker"
    ? Effect.map(rowOf(running), (row): Sign | undefined => row && { version: row.version ?? undefined, status: row.status, at: row.last_heartbeat_at })
    : Effect.map(running.plane.ask(cp.admin.checkHealth, {}), ({ value: { version } }): Sign | undefined => ({ version, status: "online", at: undefined }));

/** The worker that one starts beside itself when agents look after its factories. It is of the same service, so it ends with it. */
const besideOf = (worker: RunningWorker): RunningWorker => ({ ...worker, workerId: supervisorIdOf(worker.workerId) });

/** Asks this of a worker, and of the one beside it if there is one. */
const askBoth = (worker: RunningWorker, contract: typeof cp.workers.drainWorker | typeof cp.workers.resumeWorker) => {
  const ask = ({ plane, workerId }: RunningWorker) => plane.ask(contract, { workerId });
  return Effect.andThen(ask(worker), Effect.catchIf(ask(besideOf(worker)), ({ code }) => code === "not_found", () => Effect.void)).pipe(Effect.asVoid);
};

/** Lets a worker finish what it holds, and take nothing new. */
export const drain = (worker: RunningWorker) => askBoth(worker, cp.workers.drainWorker);
/** Lets a worker that was drained take runs again. */
export const resume = (worker: RunningWorker) => askBoth(worker, cp.workers.resumeWorker);

/** Drains workers, and takes that back from those that were not restarted or removed since. */
export const makeDrain = (print: CommandContext["print"]) => {
  /** Whether each is known to have been told: the answer may get lost. */
  const drained = new Map<RunningWorker, boolean>();
  return {
    begin: (worker: RunningWorker) => {
      drained.set(worker, false);
      return Effect.tap(drain(worker), () => Effect.sync(() => drained.set(worker, true)));
    },
    wasRestarted: (worker: RunningWorker): void => void drained.delete(worker),
    undo: Effect.suspend(() =>
      Effect.forEach(
        drained,
        ([worker, wasTold]) =>
          resume(worker).pipe(
            // One that its control plane does not have takes nothing anyway.
            Effect.catch(({ code, message }) => Effect.sync(() => (wasTold && code !== "not_found" ? print(`${worker.workerId} still takes no runs: ${message}`) : undefined))),
          ),
        { discard: true },
      ),
    ),
  };
};

/** What a worker does for a run now, in the words of the diagnosis when it may be asked for that. */
const doingFor = ({ plane, workerId }: RunningWorker, runId: string, step: string) =>
  plane.ask(cp.runs.diagnoseRun, { runId }).pipe(
    Effect.map(({ value }) => value.findings[0]?.text),
    Effect.orElseSucceed(() => undefined),
    Effect.map((text) => text ?? `${workerId} is at "${step}".`),
  );

/** How long a control plane may be away while a worker of it is waited for. */
const MAY_BE_AWAY = "5 minutes";

/** Waits until none of these workers holds a run, and says what they hold whenever that changes. */
export const untilIdle = Effect.fnUntraced(function* (workers: ReadonlyArray<RunningWorker>, { machine, print }: Pick<CommandContext, "machine" | "print">) {
  const told = new Set<string>();
  const tell = (what: string, line: Effect.Effect<string>) =>
    Effect.suspend(() => {
      if (told.has(what)) return Effect.void;
      told.add(what);
      return Effect.map(line, print);
    });
  const holdsNothing = Effect.fnUntraced(function* (worker: RunningWorker) {
    const { in_flight = 0, holds } = (yield* rowOf(worker)) ?? {};
    // An older control plane says only how many.
    if (holds === undefined) {
      if (in_flight > 0) yield* tell(`${worker.workerId} ${in_flight}`, Effect.succeed(`  ${worker.workerId} holds ${counted(in_flight, "run")}.`));
      return in_flight === 0;
    }
    for (const { runId, title, step } of holds) {
      yield* tell(`${runId} ${step}`, Effect.map(doingFor(worker, runId, step), (doing) => `  "${title}" (${runId}): ${doing}`));
    }
    return holds.length === 0;
  });
  yield* Effect.forEach(workers.flatMap((worker) => [worker, besideOf(worker)]), holdsNothing).pipe(
    Effect.retry({ while: ({ code }) => code === "transport", schedule: Schedule.spaced(machine.pace).pipe(Schedule.upTo({ duration: MAY_BE_AWAY })) }),
    Effect.repeat({ until: (all) => all.every(Boolean), schedule: Schedule.spaced(machine.pace) }),
  );
});

/** What workers called every version before they knew their own. */
const NO_VERSION: ReadonlySet<string | undefined> = new Set([undefined, "1.0.0"]);

/** How often a service may end while it is waited for: what it needs may have been away for a moment. */
const MAY_END = 2;

/**
 * Starts or restarts a service, which `act` does, and waits until it is there with this version. One whose
 * program is not known has only to have a process.
 */
export const bringUp = Effect.fnUntraced(function* (
  { pace, patience }: Machine,
  manager: ServiceManager,
  target: { readonly service: Service; readonly running: Running | undefined; readonly version: string },
  act: ReturnType<ServiceManager["restart"]>,
) {
  const { service: { id, pid }, running, version } = target;
  /** Why it does not count as back yet. */
  let missing = "It has no process.";
  const pidNow = Effect.map(manager.list, (all) => all.find((one) => one.id === id)?.pid);
  const lastHeard = running === undefined ? Effect.succeed(undefined) : Effect.map(Effect.option(signOf(running)), (sign) => Option.getOrUndefined(sign)?.at);
  const heardBefore = pid === undefined ? yield* lastHeard : undefined;
  const until = <R>(look: Effect.Effect<string | undefined, { readonly message: string }, R>) =>
    look.pipe(
      Effect.catch(({ message }) => Effect.succeed(message)),
      Effect.map((why) => {
        missing = why ?? missing;
        return why === undefined;
      }),
      Effect.repeat({ until: (isBack) => isBack, schedule: Schedule.spaced(pace) }),
    );
  const back = Effect.gen(function* () {
    // Until the old process has gone it may still answer, and be heard of.
    yield* until(Effect.map(pidNow, (now) => (now === undefined || now === pid ? "It has no new process." : undefined)));
    if (running === undefined) return;
    const before = pid === undefined ? heardBefore : yield* lastHeard;
    yield* until(
      Effect.map(signOf(running), (sign) => {
        const isHeard = sign !== undefined && sign.status === "online" && (running.role === "control-plane" || sign.at !== before);
        if (!isHeard) return `${running.plane.baseUrl} has not heard from it.`;
        return sign.version === version || NO_VERSION.has(sign.version) ? undefined : `It runs ${sign.version}.`;
      }),
    );
  });
  const ends = Effect.gen(function* () {
    const pids = new Set<number>();
    yield* Effect.orElseSucceed(pidNow, () => undefined).pipe(
      Effect.map((now) => (now === undefined || now === pid ? pids : pids.add(now)).size),
      Effect.repeat({ until: (size) => size > MAY_END, schedule: Schedule.spaced(pace) }),
    );
    missing = "It ends by itself again and again.";
  });
  yield* act;
  const isBack = yield* Effect.as(back, true).pipe(
    Effect.raceFirst(Effect.as(ends, false)),
    Effect.timeoutOrElse({ duration: patience, orElse: () => Effect.succeed(false) }),
  );
  if (isBack) return;
  const log = yield* manager.lastLines(id);
  return yield* refuse(`${id} was started and is not there with ${version}. ${missing}${log === "" ? "" : `\nThe end of its log:\n${log}`}`);
});
