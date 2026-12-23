/** What an arm sets for its factory's agents, checked before a run is given that arm. */
import type { PublicProviderView } from "@domains/agents";
import { settingsFor } from "@factorify/provider-core/model";
import { choicesSetBy, type NamedAgent } from "@factorify/sdk/settings";
import { Effect, type Schema } from "effect";

/**
 * Fails with why the arm cannot be used: it names an agent the factory does not declare, or a setting that
 * its model did not offer when a worker last listed the models. Without such a list only the names are
 * checked, and the worker checks the settings before a question is asked.
 */
export const checkArmAgents = (
  agents: ReadonlyArray<NamedAgent>,
  arm: Schema.JsonObject,
  providers: ReadonlyArray<PublicProviderView>,
): Effect.Effect<void, string> =>
  Effect.gen(function* () {
    for (const { agent, instanceId, model, reasoning, options } of yield* Effect.fromResult(choicesSetBy(arm, agents))) {
      const provider = providers.find(({ providerId }) => providerId === instanceId);
      if (!provider?.offered) continue;
      const { models, fallbackOptions } = provider.offered;
      yield* settingsFor(
        {
          displayName: provider.displayName,
          models: Effect.succeed(models),
          // A worker reports an empty list for a provider that has no fallback.
          ...(fallbackOptions.length > 0 ? { fallbackOptions } : {}),
        },
        model ?? provider.defaultModel ?? undefined,
        { reasoning, options },
      ).pipe(Effect.mapError(({ message }) => (agent === undefined ? message : `Agent "${agent}": ${message}`)));
    }
  });
