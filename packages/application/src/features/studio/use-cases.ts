/**
 * The studio's read-mostly views of the control plane: live config, runtime metrics, dashboard
 * analytics, the audit trail, spend, and alerts an operator acknowledges.
 */
import { Clock, DateTime, Effect, Option } from "effect";
import { configWarnings } from "../../workflows/configured-queues";
import { type CalendarDays, countDays } from "../../platform/calendar";
import { namedWorkspace } from "../../platform/contract";
import { keysetPage, readKeysetCursor } from "../../platform/db/keyset";
import { refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";
import { readDiagnostics } from "./diagnostics";
import { countSteps } from "./outcomes";
import { readThroughput } from "./throughput";
import { asFarInto, fewestSteps, stepsOf, stepUnitFor } from "./steps";

export const getConfig = useCase({
  ...contract.getConfig,
  deps: ["configStore", "dispatch", "providerCredentials"],
  run: (deps) =>
    configWarnings(deps).pipe(
      Effect.map((warnings) => {
        const { controlPlane: _path, machines: _machines, tidyFolders: _folders, ...config } = deps.configStore.getConfig();
        return { config, warnings };
      }),
    ),
});

export const getRuntimeMetrics = useCase({
  ...contract.getRuntimeMetrics,
  deps: ["runtimeMetrics"],
  run: (deps) => Effect.sync(() => ({ runtime: deps.runtimeMetrics.snapshot() })),
});

export const getAnalytics = useCase({
  ...contract.getAnalytics,
  deps: ["runList"],
  run: (deps, { workspaceId }) => deps.runList.analytics(namedWorkspace(workspaceId)),
});

/** More points than this are a blur in any line, and hold up everybody else while they are counted. */
const MOST_STEPS = 1000;

export const getOutcomes = useCase({
  ...contract.getOutcomes,
  deps: ["runList", "spendLedger"],
  run: (deps, { from, to, timeZone, compareFrom, compareTo, ...asked }) =>
    Effect.gen(function* () {
      const workspaceId = namedWorkspace(asked.workspaceId);
      const zone = Option.getOrUndefined(DateTime.zoneMakeNamed(timeZone));
      if (zone === undefined) return yield* refuse("bad_request", `No time zone is called "${timeZone}". Give one such as Europe/London.`);
      if ((compareFrom === undefined) !== (compareTo === undefined)) return yield* refuse("bad_request", "Give both compareFrom and compareTo, or neither.");

      const dayOf = (at: string) => DateTime.formatIsoDate(DateTime.setZone(DateTime.makeUnsafe(at), zone));
      const firstRun = from === undefined ? yield* deps.runList.firstRunAt(workspaceId) : null;
      const range = { from: from ?? (firstRun === null ? to : dayOf(firstRun)), to };
      const unit = stepUnitFor(countDays(range));
      const cut = (days: CalendarDays) => {
        if (days.to < days.from) return refuse("bad_request", "The range ends before it begins.");
        if (fewestSteps(days, unit) > MOST_STEPS) return refuse("bad_request", `That is more than ${MOST_STEPS} steps. Ask for fewer days.`);
        return Effect.succeed(stepsOf(days, unit, zone, range));
      };

      const now = yield* Clock.currentTimeMillis;
      const steps = yield* cut(range);
      const end = steps.at(-1)?.end ?? now;
      const counted = yield* countSteps(deps, steps, { now, until: end, workspaceId });
      const comparedSteps = compareFrom === undefined || compareTo === undefined ? null : yield* cut({ from: compareFrom, to: compareTo });
      return {
        by: unit,
        until: new Date(Math.min(now, end)).toISOString(),
        passMarks: yield* deps.runList.passMarks(counted.judged),
        range: counted,
        compared: comparedSteps === null ? null : yield* countSteps(deps, comparedSteps, { now, until: asFarInto(steps, comparedSteps, now), workspaceId }),
      };
    }),
});

export const getThroughput = useCase({
  ...contract.getThroughput,
  deps: ["runThroughput"],
  run: readThroughput,
});

export const getDiagnostics = useCase({
  ...contract.getDiagnostics,
  deps: ["runThroughput", "runComponents"],
  run: readDiagnostics,
});

export const listAudit = useCase({
  ...contract.listAudit,
  deps: ["auditLog"],
  run: (deps, { cursor, limit }) =>
    Effect.gen(function* () {
      const after = yield* readKeysetCursor(cursor, "Invalid keyset cursor on /v1/audit");
      return keysetPage(yield* deps.auditLog.page({ after, limit }), limit);
    }),
});

export const getSpend = useCase({
  ...contract.getSpend,
  deps: ["spendLedger", "configStore"],
  run: (deps) => deps.spendLedger.summary(new Date()).pipe(Effect.map((summary) => ({ summary, caps: deps.configStore.getConfig().spend }))),
});

export const listAlerts = useCase({
  ...contract.listAlerts,
  deps: ["alerts"],
  run: (deps, { factoryId }) => deps.alerts.list({ factoryId }).pipe(Effect.map((alerts) => ({ alerts }))),
});

export const acknowledgeAlert = useCase({
  ...contract.acknowledgeAlert,
  deps: ["alerts", "bus"],
  run: (deps, { alertId }) =>
    Effect.gen(function* () {
      const acked = yield* deps.alerts.acknowledge(alertId);
      if (!acked) {
        return yield* refuse("not_found", `Alert "${alertId}" not found`);
      }
      deps.bus.emit("notification.read", { alertId });
      return { ok: true as const, id: alertId };
    }),
});

export const acknowledgeAllAlerts = useCase({
  ...contract.acknowledgeAllAlerts,
  deps: ["alerts", "bus"],
  run: (deps) =>
    Effect.gen(function* () {
      const acknowledged = yield* deps.alerts.acknowledgeAll();
      if (acknowledged > 0) deps.bus.emit("notification.read", {});
      return { ok: true as const, acknowledged };
    }),
});

export const studioUseCases = [
  getConfig,
  getRuntimeMetrics,
  getAnalytics,
  getOutcomes,
  getThroughput,
  getDiagnostics,
  listAudit,
  getSpend,
  listAlerts,
  acknowledgeAlert,
  acknowledgeAllAlerts,
] as const;
