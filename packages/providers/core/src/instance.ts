import { Clock, Effect } from "effect";
import type { ProviderInstance, TurnFailure } from "./contract";
import type { ProviderModel } from "./model";

const KEPT_MS = 10 * 60_000;
/** Far more than any machine has. Setups that were changed must not pile up. */
const MAX_INSTANCES = 100;

/** Ask each instance for its models once, and again after ten minutes. An empty list is asked for again: its sign-in may follow. */
export const modelsPerInstance = (ask: (instance: ProviderInstance) => Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure>) => {
  const known = new Map<string, { readonly until: number; readonly models: ReadonlyArray<ProviderModel> }>();
  return ({ setup, host }: ProviderInstance): Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure> =>
    Effect.gen(function* () {
      const { apiKey, baseUrl, homePath, binaryPath } = setup;
      const key = JSON.stringify([apiKey, baseUrl, homePath, binaryPath, host.home, host.isolatedHome]);
      const now = yield* Clock.currentTimeMillis;
      const kept = known.get(key);
      if (kept && kept.until > now) return kept.models;
      const models = yield* ask({ setup, host });
      if (known.size >= MAX_INSTANCES) known.clear();
      if (models.length > 0) known.set(key, { until: now + KEPT_MS, models });
      return models;
    });
};
