/**
 * The [[queues]] of config.toml, which say how a queue starts. Once it is there, the database says what it may do.
 * And what of config.toml does nothing, which also takes the database to tell.
 */
import type { ConfigWarning } from "@factorify/config";
import { ensureIntakeQueue } from "@domains/queues";
import { inTransaction } from "@factorify/runtime";
import { Effect } from "effect";
import { queueRules } from "./queue-limit";
import type { ControlPlaneDeps } from "../platform/use-case";

/** Runs that name no queue go to it, so it is always there. */
const DEFAULT_QUEUE = "default";

/** The flags of `queues.create` that change what these settings say. */
const FLAGS = { kind: "kind", max_concurrency: "maxConcurrency", spend_cap_millicents: "spendCapMillicents" } as const;

/** Add the queues that config.toml has and the database does not. */
export const createConfiguredQueues = Effect.fnUntraced(function* ({ configStore, db, dispatch }: Pick<ControlPlaneDeps, "configStore" | "db" | "dispatch">) {
  for (const queue of configStore.getConfig().queues) {
    if ((yield* dispatch.getQueue(queue.id)) === undefined) yield* dispatch.createOrUpdateQueue(queue);
  }
  yield* inTransaction(db.orm, (tx) => ensureIntakeQueue(tx, { id: DEFAULT_QUEUE, updatedAt: new Date().toISOString() }));
});

/** All that config.toml says and that does nothing, by line: also what a queue does otherwise than its block says, and a block for a provider that nobody added. */
export const configWarnings = Effect.fnUntraced(function* ({ configStore, dispatch, providerCredentials }: Pick<ControlPlaneDeps, "configStore" | "dispatch" | "providerCredentials">) {
  const { config, warnings, queueSettings, providerBlocks } = configStore.getReading();
  const queues = yield* dispatch.listQueues(queueRules(config));
  const overruled = queueSettings.flatMap(({ queueId, key, value, line }): ReadonlyArray<ConfigWarning> => {
    const queue = queues.find(({ id }) => id === queueId);
    if (queue === undefined || value === null || queue[key] === value) return [];
    const setting = `queues.${key}`;
    const message = `${setting} = ${value} does nothing: the queue "${queueId}" is there already, with ${queue[key] ?? "no cap"}. This changes it: pnpm factorify cp queues.create --id ${queueId} --${FLAGS[key]} ${value}`;
    return [{ line, setting, message }];
  });
  const known = providerBlocks.length > 0 ? (yield* providerCredentials.listProviders()).map(({ providerId }) => providerId) : [];
  const unknown = providerBlocks
    .filter(({ id }) => !known.includes(id))
    .map(({ id, line }): ConfigWarning => ({ line, setting: "providers.id", message: `providers.id = "${id}" does nothing: there is no such provider. There are ${known.join(", ")}.` }));
  return [...warnings, ...overruled, ...unknown].sort((one, other) => one.line - other.line);
});
