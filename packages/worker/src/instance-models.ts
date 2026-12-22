/** What each configured provider offers on this machine, told to the control plane for the workbench to show. */
import type { ProviderHost, ProviderSetup } from "@tx-agent-kit/provider-core";
import { providerForProtocol } from "@tx-agent-kit/provider-registry";
import { Clock, Effect } from "effect";
import type { ControlPlaneClient, ProviderCredential, ProviderInstanceRef } from "./client";

const AGAIN_AFTER_MS = 60 * 60_000;
const AFTER_A_FAILURE_MS = 10 * 60_000;

/** How the operator set a provider up. A key counts only while the provider is to be paid with it. */
export const setupOf = ({ authMode, apiKey, baseUrl, homePath, binaryPath }: ProviderCredential): ProviderSetup => ({
  ...(authMode === "api_key" && apiKey ? { apiKey } : {}),
  baseUrl,
  homePath,
  binaryPath,
});

/**
 * Report the models of the instances whose program is here: at first, each hour, and when their
 * settings change. An instance that cannot say is left as it was last reported.
 */
export const makeModelReporter = (
  client: Pick<ControlPlaneClient, "updateOAuthFlow" | "resolveProviderCredential">,
  workerId: string,
  host: ProviderHost,
  /** Fires when the worker stops, which ends the programs still being asked. */
  stopping: AbortSignal,
): ((instances: ReadonlyArray<ProviderInstanceRef>) => Effect.Effect<void>) => {
  const reported = new Map<string, { readonly revision: string; readonly until: number }>();
  let busy = false;

  const report = ({ providerId, protocol, revision }: ProviderInstanceRef): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const last = reported.get(providerId);
      if (last && last.revision === revision && now < last.until) return;
      reported.set(providerId, { revision, until: now + AFTER_A_FAILURE_MS });
      const provider = providerForProtocol(protocol);
      if (provider === undefined) return;
      const setup = setupOf(yield* client.resolveProviderCredential(providerId));
      if (provider.missingSetup(setup) !== undefined || !(yield* provider.isPresent({ setup, host }))) return;
      const models = yield* provider.models({ setup, host });
      yield* client.updateOAuthFlow({ workerId, providerModels: [{ providerId, models, fallbackOptions: provider.fallbackOptions ?? [] }] });
      reported.set(providerId, { revision, until: now + AGAIN_AFTER_MS });
    }).pipe(
      Effect.catch((err) => Effect.logDebug(`No list of models for ${providerId}: ${err.message}`)),
      Effect.catchDefect((defect) => Effect.logError(`Could not list the models of ${providerId}`, String(defect))),
    );

  const stopped = Effect.callback<void>((resume) => {
    const stop = () => resume(Effect.void);
    stopping.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => stopping.removeEventListener("abort", stop));
  });

  return (instances) =>
    Effect.suspend(() => {
      if (busy || stopping.aborted) return Effect.void;
      busy = true;
      // Two at a time: this is not what the machine is for.
      return Effect.forEach(instances, report, { concurrency: 2, discard: true }).pipe(Effect.raceFirst(stopped), Effect.ensuring(Effect.sync(() => (busy = false))));
    });
};
