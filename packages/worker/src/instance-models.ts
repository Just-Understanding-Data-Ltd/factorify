/** What each configured provider offers on this machine, and what is left of its limits, told to the control plane. */
import { type AgentProvider, type ProviderHost, type ProviderInstance, type ProviderSetup, type TurnFailure, untilAborted } from "@factorify/provider-core";
import { providerForProtocol } from "@factorify/provider-registry";
import { Clock, Effect, Semaphore } from "effect";
import type { ControlPlaneClient, ProviderCredential, ProviderInstanceRef } from "./client";

const MINUTE_MS = 60_000;
const AFTER_A_FAILURE_MS = 10 * MINUTE_MS;

type Report = Parameters<ControlPlaneClient["updateOAuthFlow"]>[0];

/** Something that providers tell of themselves. */
interface Question {
  readonly about: string;
  readonly againAfterMs: number;
  /** Undefined for a provider that can never tell. */
  readonly of: (provider: AgentProvider, providerId: string) => ((instance: ProviderInstance) => Effect.Effect<Report, TurnFailure>) | undefined;
}

const QUESTIONS: ReadonlyArray<Question> = [
  {
    about: "models",
    againAfterMs: 60 * MINUTE_MS,
    of: ({ models, fallbackOptions = [] }, providerId) => (instance) =>
      Effect.map(models(instance), (listed) => ({ providerModels: [{ providerId, models: listed, fallbackOptions }] })),
  },
  {
    // Their numbers change with every turn, whoever starts it.
    about: "limits",
    againAfterMs: 10 * MINUTE_MS,
    of: ({ limits }, providerId) => limits && ((instance) => Effect.map(limits(instance), (left) => ({ providerLimits: [{ providerId, limits: left }] }))),
  },
];

/** How the operator set a provider up. A key counts only while the provider is to be paid with it. */
export const setupOf = ({ authMode, apiKey, baseUrl, homePath, binaryPath }: ProviderCredential): ProviderSetup => ({
  ...(authMode === "api_key" && apiKey ? { apiKey } : {}),
  baseUrl,
  homePath,
  binaryPath,
});

/** Runs the work unless the last one is still under way. */
export const unlessBusy = () => {
  const busy = Semaphore.makeUnsafe(1);
  return (work: Effect.Effect<void>): Effect.Effect<void> => Effect.asVoid(busy.withPermitsIfAvailable(1)(work));
};

/** Looks at each provider, unless it is still doing so, until the worker stops. What goes wrong with one is logged, and the rest go on. */
export const lookAtEach = (
  what: string,
  look: (instance: ProviderInstanceRef) => Effect.Effect<void, { readonly message: string }>,
  stopping: AbortSignal,
): ((instances: ReadonlyArray<ProviderInstanceRef>) => Effect.Effect<void>) => {
  const inTurn = unlessBusy();
  const safely = (instance: ProviderInstanceRef) =>
    look(instance).pipe(
      Effect.catch(({ message }) => Effect.logDebug(`Could not say ${what} ${instance.providerId}: ${message}`)),
      Effect.catchDefect((defect) => Effect.logError(`Could not look at ${what} ${instance.providerId}`, String(defect))),
    );
  // Two at a time: this is not what the machine is for.
  return (instances) => inTurn(Effect.raceFirst(untilAborted(stopping), Effect.forEach(instances, safely, { concurrency: 2, discard: true })));
};

/**
 * Report the models of the instances whose program is here, and what is left of their limits: at first,
 * from time to time, and when their settings change. What one cannot say is left as it was last reported.
 */
export const makeModelReporter = (
  client: Pick<ControlPlaneClient, "updateOAuthFlow" | "resolveProviderCredential">,
  workerId: string,
  host: ProviderHost,
  /** Fires when the worker stops, which ends the programs still being asked. */
  stopping: AbortSignal,
): ((instances: ReadonlyArray<ProviderInstanceRef>) => Effect.Effect<void>) => {
  const asked = new Map<string, { readonly revision: string; readonly until: number }>();

  const report = ({ providerId, protocol, revision }: ProviderInstanceRef) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const provider = providerForProtocol(protocol);
      if (provider === undefined) return;
      const due = QUESTIONS.flatMap(({ about, againAfterMs, of }) => {
        const key = `${about} of ${providerId}`;
        const last = asked.get(key);
        const ask = of(provider, providerId);
        if (ask === undefined || (last?.revision === revision && now < last.until)) return [];
        asked.set(key, { revision, until: now + AFTER_A_FAILURE_MS });
        return [{ key, ask, answered: () => asked.set(key, { revision, until: now + againAfterMs }) }];
      });
      if (due.length === 0) return;
      const setup = setupOf(yield* client.resolveProviderCredential(providerId));
      if (provider.missingSetup(setup) !== undefined || !(yield* provider.isPresent({ setup, host }))) return;
      for (const { key, ask, answered } of due) {
        yield* ask({ setup, host }).pipe(
          Effect.flatMap((answer) => client.updateOAuthFlow({ workerId, ...answer })),
          Effect.map(answered),
          Effect.catch((err) => Effect.logDebug(`No ${key}: ${err.message}`)),
        );
      }
    });

  return lookAtEach("what is offered by", report, stopping);
};
