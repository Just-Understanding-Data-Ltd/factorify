/** The agents a worker can ask: the configured instances whose program is on its machine. */
import { isAgentQueue, type WorkerQueue } from "@factorify/application/control-plane/worker";
import type { ProviderHost } from "@factorify/provider-core";
import { providerForProtocol } from "@factorify/provider-registry";
import { agentCapability } from "@factorify/sdk/settings";
import { Effect } from "effect";
import type { ControlPlaneClient, ProviderInstance, WorkerClientError } from "./client";
import { setupOf } from "./instance-models";

/** The capabilities of those instances. Looks for them anew each time it is run, and reads an instance's settings again only when they changed. */
const makeAgentFinder = (
  client: Pick<ControlPlaneClient, "listProviders" | "resolveProviderCredential">,
  host: ProviderHost,
): Effect.Effect<ReadonlyArray<string>, WorkerClientError> => {
  /** Whether each instance has the settings it needs. Its key is not kept. */
  const known = new Map<string, { readonly updatedAt: string; readonly isSetUp: boolean }>();

  const canAsk = ({ providerId, protocol, enabled, updatedAt, binaryPath }: ProviderInstance) =>
    Effect.gen(function* () {
      const provider = providerForProtocol(protocol);
      if (!enabled || provider === undefined || !(yield* provider.isPresent({ setup: { binaryPath: binaryPath ?? undefined }, host }))) return false;
      const before = known.get(providerId);
      if (before?.updatedAt === updatedAt) return before.isSetUp;
      const isSetUp = provider.missingSetup(setupOf(yield* client.resolveProviderCredential(providerId))) === undefined;
      known.set(providerId, { updatedAt, isSetUp });
      return isSetUp;
    });

  return Effect.suspend(() => client.listProviders()).pipe(
    Effect.flatMap((instances) => Effect.filter(instances, canAsk, { concurrency: 4 })),
    Effect.map((instances) => instances.map(({ providerId }) => agentCapability(providerId))),
  );
};

/** What a worker has to offer, kept up to date with the agents it can ask and the workflows it can carry out. */
export const makeOffer = (worker: {
  readonly client: Pick<ControlPlaneClient, "listProviders" | "resolveProviderCredential">;
  readonly host: ProviderHost;
  readonly queues: ReadonlyArray<WorkerQueue>;
  /** What else it can do, whatever is found. */
  readonly others: ReadonlyArray<string>;
  /** The workflows it can carry out now. It may come to have more, or others. */
  readonly workflows?: () => ReadonlyArray<string>;
  readonly registerAgain: (capabilities: ReadonlyArray<string>) => Effect.Effect<void, WorkerClientError>;
}) => {
  const { client, host, queues, workflows = () => [], registerAgain } = worker;
  const names = queues.map(({ name }) => name);
  const others = worker.others.filter((capability) => !names.includes(capability));
  const capabilities = [...others];
  const forAll = queues.some(isAgentQueue);
  const forOne = names.filter((name) => name.startsWith(agentCapability("")) && !worker.others.includes(name));
  const missing = [...forOne];
  const find = forAll || forOne.length > 0 ? makeAgentFinder(client, host) : Effect.succeed([]);
  /** The agents known before stay when the control plane does not answer. */
  const look = find.pipe(
    Effect.map((agents) => {
      missing.splice(0, Infinity, ...forOne.filter((name) => !agents.includes(name)));
      if (forAll) capabilities.splice(others.length, Infinity, ...agents.filter((agent) => !names.includes(agent) && !others.includes(agent)));
    }),
    Effect.catch(({ message }) => Effect.logDebug(`Could not read which agents are set up: ${message}`)),
  );
  const registered = (): ReadonlyArray<string> => [...names.filter((name) => !missing.includes(name)), ...capabilities];
  const offered = () => JSON.stringify([registered(), workflows()]);
  let told: string | undefined;
  /** Lists that change: the worker reads them whenever it places a step. */
  const live: { readonly capabilities: ReadonlyArray<string>; readonly missing: ReadonlyArray<string> } = { capabilities, missing };
  return {
    /** What it can do besides its worker queues, and which of these are for one agent that it cannot ask now. */
    ...live,
    /** All that it can do now. */
    registered,
    /** Before the worker registers for the first time. */
    look: Effect.andThen(look, Effect.sync(() => (told = offered()))),
    /** Operators add agents, and machines get new programs, while a worker runs. */
    keepUp: Effect.gen(function* () {
      yield* look;
      const now = offered();
      if (now === told) return;
      yield* registerAgain(registered());
      told = now;
    }).pipe(Effect.ignore),
  };
};
