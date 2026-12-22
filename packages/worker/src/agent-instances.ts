/** The agents a worker can ask: the configured instances whose program is on its machine. */
import type { WorkerQueue } from "@tx-agent-kit/application/control-plane/worker";
import type { ProviderHost } from "@tx-agent-kit/provider-core";
import { providerForProtocol } from "@tx-agent-kit/provider-registry";
import { agentCapability } from "@tx-agent-kit/sdk/settings";
import { Effect } from "effect";
import type { ControlPlaneClient, ProviderInstance, WorkerClientError } from "./client";
import { setupOf } from "./instance-models";
import { isAgentQueue } from "./queue-keeper";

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

/** What a worker has to offer besides its worker queues, kept up to date with the agents it can ask. */
export const makeOffer = (worker: {
  readonly client: Pick<ControlPlaneClient, "listProviders" | "resolveProviderCredential">;
  readonly host: ProviderHost;
  readonly queues: ReadonlyArray<WorkerQueue>;
  readonly others: ReadonlyArray<string>;
  readonly registerAgain: (capabilities: ReadonlyArray<string>) => Effect.Effect<void, WorkerClientError>;
}) => {
  const { client, host, queues, others, registerAgain } = worker;
  const capabilities = [...others];
  const taken = new Set([...others, ...queues.map(({ capability }) => capability)]);
  const find = queues.some(isAgentQueue) ? makeAgentFinder(client, host) : Effect.succeed([]);
  /** The agents known before stay when the control plane does not answer. */
  const look = find.pipe(
    Effect.map((agents) => {
      capabilities.splice(others.length, Infinity, ...agents.filter((agent) => !taken.has(agent)));
    }),
    Effect.catch(({ message }) => Effect.logDebug(`Could not read which agents are set up: ${message}`)),
  );
  let registered: string | undefined;
  /** One list that changes: the worker reads it whenever it registers or places a step. */
  const readable: ReadonlyArray<string> = capabilities;
  return {
    capabilities: readable,
    /** Before the worker registers for the first time. */
    look: Effect.andThen(look, Effect.sync(() => (registered = capabilities.join()))),
    /** Operators add agents, and machines get new programs, while a worker runs. */
    keepUp: Effect.gen(function* () {
      yield* look;
      const now = capabilities.join();
      if (now === registered) return;
      yield* registerAgain(capabilities);
      registered = now;
    }).pipe(Effect.ignore),
  };
};
