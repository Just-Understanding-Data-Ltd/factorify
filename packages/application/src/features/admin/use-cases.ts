/** Control-plane administration: the health probe, whether everything is set up, and on-demand database backups. */
import { Effect } from "effect";
import { diagnoseSystem as diagnose } from "../../workflows/diagnosis/system-diagnosis";
import { useCase } from "../../platform/use-case";
import { queueRules } from "../../workflows/queue-limit";
import * as contract from "./contract";

export const checkHealth = useCase({
  ...contract.checkHealth,
  deps: ["dispatch", "configStore", "workerRegistry", "bus", "build"],
  run: (deps) =>
    Effect.gen(function* () {
      const workers = yield* deps.workerRegistry.list();
      const queues = yield* deps.dispatch.listQueues(queueRules(deps.configStore.getConfig()));
      return {
        ok: true as const,
        service: "factorify-control-plane",
        version: deps.build.version,
        pageBuilt: deps.build.pageBuilt(),
        onlineWorkers: workers.filter((w) => w.status === "online").length,
        queues: queues.length,
        sseSubscribers: deps.bus.subscriberCount(),
        timestamp: new Date().toISOString(),
      };
    }),
});

export const diagnoseSystem = useCase({
  ...contract.diagnoseSystem,
  deps: ["db", "configStore", "providerCredentials", "dispatch", "workerRegistry", "instrumentation", "alerts", "runtimeMetrics", "build", "r2Config"],
  run: (deps) => diagnose(deps),
});

export const backupDatabase = useCase({
  ...contract.backupDatabase,
  deps: ["backup"],
  run: (deps) => deps.backup("operator"),
});

export const adminUseCases = [checkHealth, diagnoseSystem, backupDatabase] as const;
