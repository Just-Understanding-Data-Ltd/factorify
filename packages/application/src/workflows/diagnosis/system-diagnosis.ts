/** Whether everything is set up, in plain words, and what to do about what is not. It only reads. */
import { Effect } from "effect";
import { type Alert, waitsForYou } from "@domains/audit";
import { stoppedFactories } from "@domains/factories";
import type { ConfigWarning } from "@factorify/config";
import type { Worker } from "@domains/hosts";
import { attempt } from "@factorify/runtime";
import { type Backup, newestBackup } from "../backup";
import { claimLimits } from "../claim-rules";
import { configWarnings } from "../configured-queues";
import type { Dispatch, UnservedRuns } from "../dispatch";
import { queueRules } from "../queue-limit";
import type { Finding, SystemDiagnosis } from "../../platform/schemas-diagnosis";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { ago, BUILD_PAGE, counted, listed, loweredBy, oneLine, sentence, START_WORKER, whySlowed } from "../../platform/words";
import { cleanupFindings } from "./cleanups";
import { BRING_WORKFLOW, factoryStopped, isDraining, lastHeardFrom, layerFailed, nameOf, NAMED, reachedDailyCap, resumeQueue, spentQueue, WHY_THEY_FAIL, workflowsOf } from "./parts";

type Deps = Pick<
  ControlPlaneDeps,
  "db" | "configStore" | "dispatch" | "providerCredentials" | "workerRegistry" | "instrumentation" | "alerts" | "runtimeMetrics" | "build" | "r2Config"
>;
type Queue = Effect.Success<ReturnType<Dispatch["listQueues"]>>[number];

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

/** At most `most` lines, and how many more there are. */
const lines = (all: ReadonlyArray<string>, most = 10, inAll = all.length): ReadonlyArray<string> =>
  inAll > most ? [...all.slice(0, most), `and ${inAll - most} more`] : all;

const itself = ({ version, pageBuilt }: Deps["build"]): ReadonlyArray<Finding> => [
  { code: "version", text: `The control plane runs ${version}${version.endsWith(".changed") ? ": files were changed after that commit." : "."}` },
  pageBuilt()
    ? { code: "page", text: "The workbench's page is built." }
    : {
        code: "page",
        text: "The workbench's page is not built, so a browser only gets a note that says so.",
        todo: `Build it in the control plane's checkout: ${BUILD_PAGE}`,
      },
];

const settings = (warnings: ReadonlyArray<ConfigWarning>, isOutdated: boolean): ReadonlyArray<Finding> => {
  const dead = counted(warnings.length, "setting in config.toml does nothing, or not what it says.", "settings in config.toml do nothing, or not what they say.");
  return [
    warnings.length === 0
      ? { code: "settings", text: "Every setting in config.toml is in use." }
      : {
          code: "settings",
          text: dead,
          details: warnings.map(({ line, message }) => `line ${line}: ${message}`),
          todo: "Change or delete those lines, and restart the control plane.",
        },
    ...(isOutdated
      ? [{ code: "settings_changed", text: "config.toml was changed after the control plane read it.", todo: "Restart the control plane, so that the changes count." }]
      : []),
  ];
};

const verticals = (problems: ReadonlyArray<string>): ReadonlyArray<Finding> =>
  problems.length === 0
    ? []
    : [
        {
          code: "verticals",
          text: `When the control plane started, ${counted(problems.length, "part")} of the verticals could not be used.`,
          details: lines(problems.map((problem) => problem.trim().replace(/\s*\n\s*/g, " "))),
          todo: "Put it right, see that pnpm factorify verticals finds nothing wrong, and restart the control plane.",
        },
      ];

const oneWorker = (worker: Worker, version: string, now: number): Finding => {
  const name = nameOf(worker);
  const runs = worker.version ?? "an unknown version";
  if (worker.status === "draining") return { code: "worker", ...isDraining(worker) };
  if (worker.status === "offline") {
    return {
      code: "worker",
      text: `${name} is offline: it ${lastHeardFrom(worker, now)}, and ran ${runs}.`,
      todo: `Start it again on its machine with ${START_WORKER}, or forget it: pnpm factorify cp workers.deregister --workerId ${worker.worker_id}`,
    };
  }
  const workflows = workflowsOf(worker);
  if (workflows.length === 0) {
    return {
      code: "worker",
      text: `${name} is online, but has no workflow, so it carries out nothing.`,
      todo: "Put a vertical in the verticals folder on its machine, and start it again.",
    };
  }
  return worker.version === version
    ? { code: "worker", text: `${name} is online, runs ${runs} and has ${listed(workflows)}.` }
    : {
        code: "worker",
        text: `${name} is online, but runs ${runs} while the control plane runs ${version}.`,
        todo: "Update the one that is behind, on its machine: pnpm factorify update",
      };
};

const withoutWorker = (unserved: ReadonlyArray<UnservedRuns>): ReadonlyArray<Finding> => {
  const [first] = unserved.flatMap(({ runIds }) => runIds);
  if (first === undefined) return [];
  const count = unserved.reduce((sum, { runIds }) => sum + runIds.length, 0);
  const details = unserved.map(({ workflow, missing, runIds }) => {
    const why = missing === undefined ? "no worker has it" : `no worker that has it also offers ${listed(missing)}`;
    return `${workflow}: ${why} (${listed(runIds, 3)})`;
  });
  return [
    {
      code: "runs_without_worker",
      text: `No online worker can take ${counted(count, "queued run")}.`,
      details: lines([...details].sort()),
      todo: `See more of one: pnpm factorify diagnose ${first}`,
    },
  ];
};

type OpenRun = Effect.Success<ReturnType<Dispatch["openRunWorkflows"]>>[number];

/** The runs that are not queued now, as `withoutWorker` tells of those that are, of workflows that no online worker has. */
const withoutWorkflow = (missing: ReadonlyArray<readonly [string, ReadonlyArray<OpenRun>]>): ReadonlyArray<Finding> => {
  const waiting = missing.flatMap(([workflow, runs]) => {
    const ids = runs.flatMap(({ id, status }) => (status === "queued" ? [] : [id]));
    return ids.length === 0 ? [] : [{ workflow, ids }];
  });
  const count = waiting.reduce((sum, { ids }) => sum + ids.length, 0);
  if (count === 0) return [];
  return [
    {
      code: "workflow_missing",
      text: `${counted(count, "run that waits needs", "runs that wait need")} a workflow that no online worker has.`,
      details: lines(waiting.map(({ workflow, ids }) => `${workflow}: ${listed(ids, 3)}`)),
      todo: BRING_WORKFLOW,
    },
  ];
};

/** What is out of the ordinary about a queue. Only a queue that keeps runs waiting needs something done. */
const oneQueue = (queue: Queue, repeatedFailures: number): Finding | undefined => {
  const { id, status, queued, limit, max_concurrency, adapting, last_signal } = queue;
  const its = `The queue "${id}"`;
  if (status !== "active") {
    const code = `queue_${status}`;
    return queued === 0
      ? { code, text: `${its} is ${status}. No run waits in it.` }
      : { code, text: `${its} is ${status}, and ${counted(queued, "run waits", "runs wait")} in it.`, todo: resumeQueue(id) };
  }
  const slowed = whySlowed(queue, repeatedFailures);
  if (slowed !== undefined) return { code: "queue_slowed", text: `${its} takes one run at a time: ${slowed}`, todo: WHY_THEY_FAIL };
  if (!adapting || limit >= max_concurrency) return undefined;
  const last = last_signal ? `, last because of ${loweredBy(last_signal)}` : "";
  return { code: "queue_lowered", text: `${its} lowered its own limit to ${limit} of ${max_concurrency}${last}.` };
};

const allQueues = (queues: ReadonlyArray<Queue>, repeatedFailures: number): ReadonlyArray<Finding> => {
  const unusual = queues.flatMap((queue) => oneQueue(queue, repeatedFailures) ?? []);
  if (unusual.length > 0) return unusual;
  const total = (count: (queue: Queue) => number) => queues.reduce((sum, queue) => sum + count(queue), 0);
  const running = total((queue) => queue.running);
  const queued = total((queue) => queue.queued);
  return [{ code: "queues", text: `Every queue is open, with ${running === 0 ? "no run" : counted(running, "run")} under way and ${queued === 0 ? "none" : queued} waiting.` }];
};

const openAlerts = (alerts: ReadonlyArray<Alert>, inAll: number, now: number): Finding => {
  const open = alerts.filter(waitsForYou);
  const [latest] = open;
  if (latest === undefined) return { code: "alerts", text: "No alert is open." };
  return {
    code: "alerts",
    text: `${counted(inAll, "alert is", "alerts are")} open.`,
    details: lines(
      open.map(({ id, title, detail, created_at }) => `${title}: ${sentence(oneLine(detail))} (${ago(created_at, now)}, ${id})`),
      NAMED,
      inAll,
    ),
    todo: `Once one is dealt with: pnpm factorify cp alerts.acknowledge --alertId ${latest.id}`,
  };
};

const every = (hours: number): string => (hours === 1 ? "every hour" : hours === 24 ? "every day" : `every ${hours} hours`);

/** With R2 the control plane makes one every `everyHours`, unless that is 0, and tries one that failed again an hour later. */
const lastBackup = (last: Backup | undefined, { hasR2, everyHours, upMs }: { readonly hasR2: boolean; readonly everyHours: number; readonly upMs: number }, now: number): Finding => {
  const age = last === undefined ? Number.POSITIVE_INFINITY : now - Date.parse(last.at);
  const when = last === undefined ? "never backed up" : `last backed up ${ago(last.at, now)}, ${last.isInR2 ? "to R2" : "on the control plane's machine only"}`;
  if (hasR2 && everyHours > 0) {
    const lateMs = last?.isInR2 ? age - everyHours * HOUR : Number.POSITIVE_INFINITY;
    if (Math.min(lateMs, upMs) > 2 * HOUR) {
      return {
        code: "backup",
        text: `The database was ${when}. That should happen ${every(everyHours)}.`,
        todo: "See in the control plane's log why it fails, or try it now: pnpm factorify cp admin.backupDb",
      };
    }
    return { code: "backup", text: `The database was ${when}.${lateMs >= 0 ? " A copy goes to R2 soon." : ""}` };
  }
  const byItself = `${hasR2 ? "with every_hours = 0 under [backups]" : "without R2"} that does not happen by itself.`;
  const daily = hasR2 ? "set every_hours = 24 under [backups] in config.toml, and restart the control plane" : "set the R2 variables (docs/SETTINGS.md)";
  return {
    code: "backup",
    text: `The database was ${when}${last === undefined ? `, and ${byItself}` : `. W${byItself.slice(1)}`}`,
    ...(age > WEEK ? { todo: `Make one now: pnpm factorify cp admin.backupDb. For one every day, ${daily}.` } : {}),
  };
};

export const diagnoseSystem = Effect.fnUntraced(function* (deps: Deps) {
  const now = Date.now();
  const config = deps.configStore.getConfig();
  const rules = queueRules(config);
  const { version } = deps.build;
  const workers = yield* deps.workerRegistry.list();
  const online = workers.filter(({ status }) => status === "online").map(({ worker_id }) => worker_id);
  const openRuns = yield* deps.dispatch.openRunWorkflows();
  const needed = [...new Set(openRuns.map(({ workflow }) => workflow))].map((workflow) => [workflow, openRuns.filter((run) => run.workflow === workflow)] as const);
  const having = (workflow: string) => workers.filter((worker) => worker.status === "online" && workflowsOf(worker).includes(workflow)).map(({ worker_id }) => worker_id);
  const queues = yield* deps.dispatch.listQueues(rules);
  const queued = queues.reduce((sum, queue) => sum + queue.queued, 0);
  const { dailyCap, refusals } = yield* deps.dispatch.explainQueues(
    queues.map(({ id }) => id),
    { ...claimLimits(config), now: new Date(now) },
  );
  const stops = yield* attempt("all", () => [...stoppedFactories(deps.db.orm).values()]);
  const backup = yield* newestBackup(deps, new Date(now));
  const waiting: Finding = {
    code: "runs_without_worker",
    text: `${counted(queued, "run is", "runs are")} queued, and no worker is online to take ${queued === 1 ? "it" : "them"}.`,
    todo: `Start a worker: ${START_WORKER}`,
  };
  return {
    version,
    pageBuilt: deps.build.pageBuilt(),
    checks: [
      ...itself(deps.build),
      ...settings(yield* configWarnings(deps), deps.configStore.isOutdated()),
      ...verticals(deps.build.verticalProblems),
      ...workers.map((worker) => oneWorker(worker, version, now)),
      ...[layerFailed(workers)].flatMap((finding) => finding ?? []),
      ...(workers.length > 0 ? [] : [{ code: "no_worker", text: "No worker is registered, so no run is carried out.", todo: `Start one: ${START_WORKER}` }]),
      ...(online.length > 0 ? withoutWorker(yield* deps.dispatch.unservedRuns(online)) : workers.length > 0 && queued > 0 ? [waiting] : []),
      ...withoutWorkflow(needed.filter(([workflow]) => having(workflow).length === 0)),
      ...stops.map((stop) => factoryStopped(`The factory "${stop.factory_id}"`, stop, now)),
      ...allQueues(queues, rules.repeatedFailures),
      ...(dailyCap ? [reachedDailyCap(dailyCap, now)] : []),
      ...[...refusals].flatMap(([id, refusal]) => (refusal.reason === "spent" ? [spentQueue(`The queue "${id}"`, id, refusal, now)] : [])),
      openAlerts(yield* deps.alerts.list(), yield* deps.alerts.countWaiting(), now),
      lastBackup(backup, { hasR2: deps.r2Config !== undefined, everyHours: config.backups.everyHours, upMs: deps.runtimeMetrics.snapshot().uptimeSec * 1000 }, now),
      ...(yield* cleanupFindings(deps, now)),
    ],
    workers: workers.map((worker) => ({
      workerId: worker.worker_id,
      host: worker.host_slug,
      version: worker.version,
      status: worker.status,
      lastHeartbeatAt: worker.last_heartbeat_at,
    })),
    lastBackupAt: backup?.at ?? null,
    workflowsInUse: needed.map(([workflow, runs]) => ({ workflow, runs: runs.length, workers: having(workflow) })),
  } satisfies SystemDiagnosis;
});
