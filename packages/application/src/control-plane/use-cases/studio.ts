/**
 * The studio's read-mostly views of the control plane: live config, runtime metrics, dashboard
 * analytics, the audit trail, spend, and alerts an operator acknowledges.
 */
import { Effect } from "effect";
import { ControlPlaneError } from "../schemas";
import { fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/studio";

export const getConfig = useCase({
  ...contract.getConfig,
  deps: ["configStore"],
  run: (deps) =>
    Effect.sync(() => {
      const config = deps.configStore.getConfig();
      return {
        config: {
          ...config,
          controlPlane: { port: config.controlPlane.port },
          storage: {
            evictIntermediateAfterRun: config.storage.evictIntermediateAfterRun,
            r2BackupRequired: config.storage.r2BackupRequired,
            r2Bucket: config.storage.r2Bucket,
          },
        },
      };
    }),
});

export const getRuntimeMetrics = useCase({
  ...contract.getRuntimeMetrics,
  deps: ["runtimeMetrics"],
  run: (deps) => Effect.sync(() => ({ runtime: deps.runtimeMetrics.snapshot() })),
});

export const getAnalytics = useCase({
  ...contract.getAnalytics,
  deps: ["enterpriseRepo", "instrumentation", "workerRegistry"],
  run: (deps) =>
    Effect.gen(function* () {
      const analytics = yield* deps.enterpriseRepo.getDashboardAnalytics();
      const workerHistory = yield* deps.workerRegistry.heartbeatHistory().pipe(Effect.mapError(fromDomainError));
      const eventCounts = yield* deps.instrumentation.countsByType();
      return { ...analytics, workerHistory, eventCounts };
    }),
});

export const listAudit = useCase({
  ...contract.listAudit,
  deps: ["enterpriseRepo"],
  run: (deps, { cursor, limit }) => deps.enterpriseRepo.listAuditKeyset({ ...(cursor ? { cursor } : {}), limit }),
});

export const getSpend = useCase({
  ...contract.getSpend,
  deps: ["telRepo", "configStore"],
  run: (deps) =>
    deps.telRepo
      .getSpendSummary()
      .pipe(Effect.map((summary) => ({ summary, caps: deps.configStore.getConfig().spend }))),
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
