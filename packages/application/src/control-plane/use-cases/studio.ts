/**
 * The studio's read-mostly views of the control plane: live config, runtime metrics, dashboard
 * analytics, the audit trail, spend, and alerts an operator acknowledges.
 */
import { Effect } from "effect";
import { configWarnings } from "../configured-queues";
import { keysetPage, readKeysetCursor } from "../db/keyset";
import { ControlPlaneError } from "../schemas";
import { fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/studio";

export const getConfig = useCase({
  ...contract.getConfig,
  deps: ["configStore", "execRepo"],
  run: (deps) =>
    configWarnings(deps).pipe(
      Effect.map((warnings) => {
        const { controlPlane: _path, machines: _machines, ...config } = deps.configStore.getConfig();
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
  deps: ["runList", "instrumentation", "workerRegistry"],
  run: (deps) =>
    Effect.gen(function* () {
      const analytics = yield* deps.runList.analytics();
      const workerHistory = yield* deps.workerRegistry.heartbeatHistory().pipe(Effect.mapError(fromDomainError));
      const eventCounts = yield* deps.instrumentation.countsByType();
      return { ...analytics, workerHistory, eventCounts };
    }),
});

export const listAudit = useCase({
  ...contract.listAudit,
  deps: ["auditLog"],
  run: (deps, { cursor, ...input }) =>
    Effect.gen(function* () {
      const limit = Math.min(200, input.limit);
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
  run: (deps) => deps.alerts.list().pipe(Effect.map((alerts) => ({ alerts })), Effect.mapError(fromDomainError)),
});

export const acknowledgeAlert = useCase({
  ...contract.acknowledgeAlert,
  deps: ["alerts"],
  run: (deps, { alertId }) =>
    Effect.gen(function* () {
      const acked = yield* deps.alerts.acknowledge(alertId).pipe(Effect.mapError(fromDomainError));
      if (!acked) {
        return yield* new ControlPlaneError({ code: "not_found", message: `Alert "${alertId}" not found` });
      }
      return { ok: true as const, id: alertId };
    }),
});

export const studioUseCases = [
  getConfig,
  getRuntimeMetrics,
  getAnalytics,
  listAudit,
  getSpend,
  listAlerts,
  acknowledgeAlert,
] as const;
