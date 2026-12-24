/** Starting the work that Factorify does for itself: each piece is a run of a factory of its own, so leases, retries, spend caps and transcripts are those of any run. */
import { hashRunConfig } from "@domains/factories";
import { insertQueuedRootRun, sha256Hex } from "@domains/factory-runs";
import { ensureIntakeQueue } from "@domains/queues";
import { newHexId } from "@factorify/runtime";
import type { FactorifyVerticalPlugin } from "@factorify/sdk/factory-settings";
import { Effect, type Schema } from "effect";
import type { SqliteDb } from "../platform/db/sqlite";
import type { ControlPlaneDeps } from "../platform/use-case";
import { writeVerticalPlugin } from "./plugins";

/** One of our factories, as its runs are started. */
export interface BuiltIn {
  readonly plugin: FactorifyVerticalPlugin;
  readonly factoryId: string;
  readonly queueId: string;
  /** How many of its runs go at once, all workers together. */
  readonly maxConcurrency: number;
  /** What the ids of its runs begin with. */
  readonly prefix: string;
}

interface Started {
  readonly runId: string;
  readonly runConfigSha256: string;
}

/** Queue a run of one of our factories, with the factory and its queue. Joins the caller's transaction. */
export const insertBuiltInRun = <I extends object>(
  db: SqliteDb,
  { plugin, factoryId, queueId, maxConcurrency, prefix }: BuiltIn,
  run: {
    readonly title: string;
    readonly input: I;
    /** What its manifest says besides. */
    readonly also?: Schema.JsonObject;
    readonly requiredCapabilities?: ReadonlyArray<string>;
    readonly now: Date;
  },
): Started => {
  const runId = newHexId(prefix);
  const { title, input, also = {}, requiredCapabilities } = run;
  const createdAt = run.now.toISOString();
  const runConfig = { ...input, factoryId, armId: "default", priority: "normal", schemaVersion: "1.0.0" };
  const runConfigSha256 = hashRunConfig(runConfig);
  const inputSha256 = sha256Hex(JSON.stringify(input));
  ensureIntakeQueue(db.orm, { id: queueId, maxConcurrency, updatedAt: createdAt });
  writeVerticalPlugin(db, plugin);
  insertQueuedRootRun(db.orm, {
    id: runId,
    factoryId,
    queueId,
    armId: "default",
    title,
    inputSha256,
    priority: "normal",
    manifestJson: JSON.stringify({ ...also, runId, factoryId, armId: "default", inputSha256, runConfig, runConfigSha256, config: {}, payload: input }),
    requiredCapabilities,
    createdAt,
  });
  return { runId, runConfigSha256 };
};

/** Tell whoever follows the control plane of a run that was queued, once its transaction has committed. */
export const announceBuiltInRun = (
  deps: Pick<ControlPlaneDeps, "instrumentation" | "bus">,
  { factoryId, queueId }: BuiltIn,
  { runId, runConfigSha256, actor, targetFactoryId }: Started & { readonly actor: string; readonly targetFactoryId: string },
) =>
  Effect.gen(function* () {
    yield* deps.instrumentation.emit({
      eventType: "run_created",
      actor,
      runId,
      factoryId,
      queueId,
      payload: { armId: "default", priority: "normal", runConfigSha256, targetFactoryId },
    });
    deps.bus.emit("queue.pushed", { queueId, count: 1 });
  });
