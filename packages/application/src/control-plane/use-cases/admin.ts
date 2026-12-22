/** Control-plane administration: the health probe and on-demand database backups. */
import { Effect } from "effect";
import { fromDomainError, useCase } from "../use-case";
import { queueRules } from "../queue-limit";
import * as contract from "../catalog/admin";

export const checkHealth = useCase({
  ...contract.checkHealth,
  deps: ["execRepo", "configStore", "workerRegistry", "bus", "build"],
  run: (deps) =>
    Effect.gen(function* () {
      const workers = yield* deps.workerRegistry.list().pipe(Effect.mapError(fromDomainError));
      const queues = yield* deps.execRepo.listQueues(queueRules(deps.configStore.getConfig()));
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

export const backupDatabase = useCase({
  ...contract.backupDatabase,
  deps: ["backup"],
  run: (deps) => deps.backup("operator"),
});

export const adminUseCases = [checkHealth, backupDatabase] as const;
