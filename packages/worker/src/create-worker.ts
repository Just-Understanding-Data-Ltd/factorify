/** A worker as a value: what a script and `factorify worker start` both start. */
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type R2S3Config, readWorkerQueues, runFoldersOf, type WorkerQueueSettings, workerQueueText } from "@factorify/application/control-plane/worker";
import { cleanDisk, type CleanupHost, cleanWorktrees, machineCapability } from "@factorify/cleanup";
import { codeVersion } from "@factorify/config";
import type { MediaProvider } from "@factorify/media-core";
import { improveInstructions } from "@factorify/optimizer";
import { type AnyWorkflow, StepError } from "@factorify/sdk";
import { runWorkflow, type WorkflowRegistry, workflowRegistry } from "@factorify/sdk/engine";
import { workflowKey } from "@factorify/sdk/protocol";
import { codeCapability, supervise, supervisorIdOf } from "@factorify/supervisor";
import { Effect, Schema, type Scope } from "effect";
import { makeOffer } from "./agent-instances";
import { DEFAULT_AGENT_WORKSPACE_ROOT } from "./agent-bridge";
import { cleanupHost } from "./cleanup/host";
import { makeControlPlaneClient, type WorkerClientError } from "./client";
import { machineFolder, stateFolder } from "./machine-share";
import { mediaCapabilities } from "./media";
import { thisHost } from "./oauth-driver";
import type { SupervisedFactory } from "./supervision/factory-code";
import { supervisionHost } from "./supervision/machine";
import { startWorker } from "./worker-loop";

/** Why a worker could not start, or ended by itself (`outdated`); `message` says what to do about it. */
export class WorkerStartError extends Schema.TaggedError<WorkerStartError>()("WorkerStartError", {
  reason: Schema.Literals(["unreachable", "token_refused", "refused", "duplicate_workflow", "invalid_queues", "outdated"]),
  message: Schema.String,
}) {}

/** Every worker can do these without being told to; a clean-up only on the machine it is for. */
const builtInWorkflows = (machine?: CleanupHost): ReadonlyArray<AnyWorkflow> => [improveInstructions, cleanDisk(() => machine), cleanWorktrees(() => machine)];

/** Every worker can do these without being told to. The control plane has runs of them only when it is set to. */
export const BUILT_IN_WORKFLOWS: ReadonlyArray<AnyWorkflow> = builtInWorkflows();

/** Factorify's own code, which no clean-up looks into. */
const CODE_FOLDER = fileURLToPath(new URL("../../..", import.meta.url));

/** What a worker takes when nobody says: steps ask for these by name in `needs`. */
const DEFAULT_QUEUES: WorkerQueueSettings = { "gpu:heavy": 1, "gpu:light": 2, render: 3, "agent-bridge": 4 };

export interface WorkerOptions {
  /** The control plane's address. */
  readonly url: string;
  /** The worker token. A control plane on loopback may ask for none. */
  readonly token?: string | undefined;
  /** The workflows this worker carries out. */
  readonly workflows: ReadonlyArray<AnyWorkflow>;
  /** The factories among them that an agent looks after, as `loadWorkflows` finds them: this worker has their code, and can use a change to it. */
  readonly supervised?: ReadonlyArray<SupervisedFactory> | undefined;
  /**
   * What it can do, how much of each at once, and what that uses up:
   * `{ film: { slots: 2, resource: "gpu", memoryGb: 20 }, agent: 4 }`. DEFAULT_QUEUES when absent.
   * The queue "agent", or "agent-bridge", is for all agents together.
   */
  readonly queues?: WorkerQueueSettings | undefined;
  /** Shown in the workbench, and part of the worker's id: give two workers on one machine different names. */
  readonly name?: string | undefined;
  /** What else its steps may ask for, without a limit. */
  readonly capabilities?: ReadonlyArray<string> | undefined;
  /** The control plane's artifacts folder, when this machine shares it. Otherwise files are sent over HTTP. */
  readonly artifactsRoot?: string | undefined;
  /** Replaces the id made from the host and the name. It must stay the same across restarts. */
  readonly id?: string | undefined;
  readonly hostSlug?: string | undefined;
  /** Which code it runs, shown beside it; read from Factorify's checkout by default. */
  readonly version?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  /** How often it says that it is alive; 15 seconds by default. One that is quiet for longer than `[workers] lease_reclaim_ttl_sec`, 90 seconds by default, loses its runs. */
  readonly heartbeatIntervalMs?: number | undefined;
  /** How often a held run's lease is renewed, which is also how soon a cancellation is noticed; 30 seconds by default. */
  readonly leaseRenewIntervalMs?: number | undefined;
  readonly shutdownGraceMs?: number | undefined;
  /** Where files go when this worker has its own way into R2. */
  readonly r2?: R2S3Config | undefined;
  /** The providers of images, video and audio its steps can use, each with its key. `mediaFromEnv` finds them in an environment. */
  readonly media?: ReadonlyArray<MediaProvider> | undefined;
  /** Told once the worker is registered and takes work. Without it that is logged, and so is why the worker ended by itself. */
  readonly onStarted?: ((worker: StartedWorker) => void) | undefined;
}

export interface StartedWorker {
  readonly workerId: string;
  /** `name@version` of each workflow it was given and can carry out now. */
  readonly workflows: ReadonlyArray<string>;
  /** Each worker queue as text, such as `agent=4@provider`. */
  readonly queues: ReadonlyArray<string>;
  readonly capabilities: ReadonlyArray<string>;
}

export interface Worker {
  /**
   * Works until interrupted, then finishes or hands back what it holds before the interruption ends. It ends by itself,
   * with the runs it holds done, when the control plane is newer than it and gives answers it cannot read.
   */
  readonly run: () => Effect.Effect<never, WorkerStartError>;
}

const slug = (text: string): string => text.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-+|-+$/g, "").slice(0, 40);

/** The id of a worker that was given none: its machine's name, and its own. */
export const workerIdOf = (host: string, name: string | undefined): string =>
  `worker-${[slug(host.split(".")[0] ?? host), slug(name ?? "")].filter(Boolean).join("-")}`;

const startError =
  (url: string) =>
  ({ status, undecodable, message }: WorkerClientError): WorkerStartError =>
    status === undefined && !undecodable
      ? new WorkerStartError({ reason: "unreachable", message: `No control plane answers at ${url} (${message})` })
      : status === 401
        ? new WorkerStartError({ reason: "token_refused", message: `The control plane at ${url} refused the worker token` })
        : new WorkerStartError({ reason: "refused", message: `The control plane at ${url} did not register this worker: ${message}` });

const registryOf = (workflows: ReadonlyArray<AnyWorkflow>): Effect.Effect<WorkflowRegistry, WorkerStartError, Scope.Scope> =>
  Effect.mapError(workflowRegistry(workflows), ({ message }) => new WorkerStartError({ reason: "duplicate_workflow", message }));

/** One worker, which carries out what is in this registry. */
const work = (options: WorkerOptions, registry: WorkflowRegistry, engine: typeof runWorkflow): Effect.Effect<never, WorkerStartError> =>
  Effect.gen(function* () {
    const { url, workflows, name, capabilities = [], artifactsRoot, media, r2, leaseRenewIntervalMs, shutdownGraceMs } = options;
    const read = readWorkerQueues(options.queues ?? DEFAULT_QUEUES);
    if (!read.ok) return yield* new WorkerStartError({ reason: "invalid_queues", message: `Worker queues: ${read.message}` });
    const { queues } = read;
    const host = options.hostSlug ?? hostname();
    const workerId = options.id ?? workerIdOf(host, name);
    const version = options.version ?? codeVersion();
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;

    const client = makeControlPlaneClient({ baseUrl: url, bearerToken: options.token ?? "", workerId });
    /** `refresh`: it was already running, and only changed what it offers. When it was drained, it stays drained. */
    const register = (offered: ReadonlyArray<string>, refresh?: true) =>
      client.register({
        hostSlug: host,
        name: name ?? "Worker",
        capabilities: offered,
        maxConcurrency: queues.reduce((sum, { slots }) => sum + slots, 0),
        version,
        workflows: registry.keys(),
        refresh,
      });
    const offer = makeOffer({
      client,
      host: thisHost(),
      queues,
      others: [...new Set([...capabilities, ...mediaCapabilities(media)])],
      workflows: registry.keys,
      registerAgain: (offered) => register(offered, true),
    });
    yield* offer.look;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { over } = yield* Effect.acquireRelease(
          startWorker({
            client,
            register: Effect.suspend(() => register(offer.registered())),
            controlPlaneUrl: url,
            workerId,
            hostSlug: host,
            queues,
            capabilities: offer.capabilities,
            missing: offer.missing,
            workflows: registry,
            pollIntervalMs: options.pollIntervalMs ?? 3000,
            heartbeatIntervalMs,
            runtime: { artifactsRoot: artifactsRoot || undefined, media, r2 },
            leaseRenewIntervalMs,
            shutdownGraceMs,
            runWorkflow: engine,
          }).pipe(Effect.mapError(startError(url))),
          (worker) => worker.stop(),
          // Registering is retried for a while, and must not hold up an interruption.
          { interruptible: true },
        );
        yield* offer.keepUp;
        yield* Effect.forkScoped(Effect.forever(Effect.delay(offer.keepUp, heartbeatIntervalMs)));
        const own = [...new Set(workflows.map(workflowKey))].filter((key) => registry.keys().includes(key));
        if (options.onStarted) options.onStarted({ workerId, workflows: own, queues: queues.map(workerQueueText), capabilities: [...offer.capabilities] });
        else yield* Effect.log(`Worker ${workerId} takes ${own.join(", ")} from ${url}`);
        return yield* new WorkerStartError({ reason: "outdated", message: yield* over });
      }),
    );
  });

/** A person who ends a supervisor sees it stop within this time. */
const SUPERVISOR_RENEW_MS = 5_000;

/**
 * The worker beside a worker, for the agents that look after its factories. It has places of its own, so that they are
 * asked also while the other one is full, and it puts the code that they change in the place of the other one's.
 */
const workOfSupervisors = (options: WorkerOptions, supervised: ReadonlyArray<SupervisedFactory>, code: WorkflowRegistry, engine: typeof runWorkflow) =>
  Effect.gen(function* () {
    const { url, token, hostSlug, version, pollIntervalMs, heartbeatIntervalMs, shutdownGraceMs } = options;
    const id = supervisorIdOf(options.id ?? workerIdOf(hostSlug ?? hostname(), options.name));
    const name = options.name === undefined ? "Supervisor" : `${options.name} supervisor`;
    const client = makeControlPlaneClient({ baseUrl: url, bearerToken: token ?? "", workerId: id });
    const hosts = new Map(supervised.map((factory) => [factory.id, supervisionHost(factory, client, code)]));
    const workflows = [supervise((factoryId) => hosts.get(factoryId))];
    const own: WorkerOptions = {
      url,
      token,
      id,
      name,
      hostSlug,
      version,
      workflows,
      pollIntervalMs,
      heartbeatIntervalMs,
      shutdownGraceMs,
      queues: { agent: supervised.length },
      capabilities: supervised.map((factory) => codeCapability(factory.id)),
      leaseRenewIntervalMs: SUPERVISOR_RENEW_MS,
      onStarted: () => undefined,
    };
    return yield* work(own, yield* registryOf(workflows), engine);
  }).pipe(
    // The other one may have hours of work under way, and it ends by itself once it cannot read an answer either.
    Effect.catchIf(({ reason }) => reason === "outdated", ({ message }) => Effect.andThen(Effect.logWarning(`No supervisor is started here any more. ${message}`), Effect.never)),
  );

/** The machine of a worker, as its clean-ups use it. */
const machineOf = (options: WorkerOptions, host: string): CleanupHost => {
  const client = makeControlPlaneClient({ baseUrl: options.url, bearerToken: options.token ?? "", workerId: options.id ?? workerIdOf(host, options.name) });
  const own = [
    DEFAULT_AGENT_WORKSPACE_ROOT,
    join(tmpdir(), "factorify-harness-home"),
    join(tmpdir(), "factorify-owed-spend"),
    dirname(stateFolder("machine")),
    machineFolder(),
    join(homedir(), ".config", "factorify"),
    CODE_FOLDER,
    ...(options.artifactsRoot ? [options.artifactsRoot] : []),
  ];
  return cleanupHost({
    name: host,
    runFolders: runFoldersOf(DEFAULT_AGENT_WORKSPACE_ROOT, options.url),
    workspaces: DEFAULT_AGENT_WORKSPACE_ROOT,
    ownFolders: own,
    machineFolder: machineFolder(),
    settledRuns: (held, runIds) =>
      client
        .settledRuns(held, runIds)
        .pipe(Effect.mapError(({ message }) => new StepError({ signature: "control_plane_unreachable", message: `The control plane could not say which runs are over: ${message}`, retryable: true }))),
    checkRemoval: (held) =>
      client.checkRemoval(held).pipe(
        Effect.map(({ mayRemove, rules, at }) => ({ mayRemove, rules, nowMs: Date.parse(at) })),
        Effect.mapError(({ message }) => new StepError({ signature: "control_plane_unreachable", message: `The control plane could not say whether this clean-up may remove: ${message}`, retryable: true })),
      ),
  });
};

/** A worker on another engine than the SDK's, for tests. */
export const makeWorker = (options: WorkerOptions, engine: typeof runWorkflow): Worker => {
  const running = Effect.gen(function* () {
    const { supervised = [] } = options;
    const host = options.hostSlug ?? hostname();
    // Its layers stay open until everything that this worker holds has ended.
    const registry = yield* registryOf([...options.workflows, ...builtInWorkflows(machineOf(options, host))]);
    // Only this worker offers its machine, so that the steps of a clean-up of it come here.
    const main = work({ ...options, capabilities: [...(options.capabilities ?? []), machineCapability(host)] }, registry, engine);
    // Either one that cannot start ends both.
    return yield* supervised.length === 0 ? main : Effect.raceFirst(main, workOfSupervisors(options, supervised, registry, engine));
  }).pipe(Effect.scoped);
  // A script runs it in a fiber, which would end without a word.
  return { run: () => (options.onStarted ? running : Effect.tapError(running, ({ message }) => Effect.logError(message))) };
};

/** A worker for these workflows. docs/WORKFLOWS.md shows how a script starts and stops it. */
export const createWorker = (options: WorkerOptions): Worker => makeWorker(options, runWorkflow);
