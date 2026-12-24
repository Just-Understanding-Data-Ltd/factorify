import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { defaultFactorifyConfig } from "@factorify/config";
import { createQueue, queueSaturation } from "../features/queues/use-cases";
import { heartbeatWorker, registerWorker } from "../features/workers/use-cases";
import { fixedConfigStore } from "../platform/testing";
import { openFactoryTestDeps } from "./run-workflow/testing";

describe("queues.saturation", () => {
  it.effect("reports online worker GPU/CPU load, resource queues, and intake replenishment deficits", () =>
    Effect.gen(function* () {
      const { deps } = yield* openFactoryTestDeps(fixedConfigStore(defaultFactorifyConfig));

      yield* createQueue.run(deps, { id: "alpha", kind: "intake", maxConcurrency: 3 });
      yield* createQueue.run(deps, { id: "beta", kind: "intake", maxConcurrency: 3 });
      yield* createQueue.run(deps, { id: "gpu-render", kind: "resource", maxConcurrency: 2 });

      yield* registerWorker.run(deps, {
        workerId: "studio-1",
        hostSlug: "studio",
        name: "Studio Worker",
        capabilities: ["gpu-render", "agent"],
        maxConcurrency: 4,
      });
      yield* heartbeatWorker.run(deps, {
        workerId: "studio-1",
        inFlight: 2,
        ramFreeGb: 64,
        load: {
          cpuBusy: 0.45,
          gpuBusy: 0.91,
          queues: [
            { name: "gpu-render", resource: "gpu", limit: 2, slots: 2, running: 2, waiting: 1 },
            { name: "agent", resource: "provider", limit: 4, slots: 4, running: 2, waiting: 0 },
          ],
        },
      });

      const report = yield* queueSaturation.run(deps, { watermark: 4 });

      expect(report.onlineWorkers).toBe(1);
      expect(report.maxGpuBusy).toBe(0.91);
      expect(report.maxCpuBusy).toBe(0.45);
      expect(report.minRamFreeGb).toBe(64);
      expect(report.resources).toEqual([
        { name: "agent", resource: "provider", running: 2, limit: 4, slots: 4, waiting: 0 },
        { name: "gpu-render", resource: "gpu", running: 2, limit: 2, slots: 2, waiting: 1 },
      ]);

      const alpha = report.queues.find((queue) => queue.id === "alpha");
      const beta = report.queues.find((queue) => queue.id === "beta");
      const gpuRender = report.queues.find((queue) => queue.id === "gpu-render");
      expect(alpha).toMatchObject({ kind: "intake", deficit: 4, plannedEnqueue: 4, andonSlowed: false });
      expect(beta).toMatchObject({ kind: "intake", deficit: 4, plannedEnqueue: 4, andonSlowed: false });
      expect(gpuRender).toMatchObject({ kind: "resource", deficit: 0, plannedEnqueue: 0 });
    }).pipe(Effect.scoped),
  );
});
