/** A worker as a value: what a script, the CLI and this package's own program all start. */
import { hostname } from "node:os";
import { parseLanes } from "@tx-agent-kit/application/control-plane/worker";
import type { MediaProvider } from "@tx-agent-kit/media-core";
import { improveInstructions } from "@tx-agent-kit/optimizer";
import type { AnyWorkflow } from "@tx-agent-kit/sdk";
import { runWorkflow, workflowRegistry } from "@tx-agent-kit/sdk/engine";
import { workflowKey } from "@tx-agent-kit/sdk/protocol";
import { Effect, Schema } from "effect";
import { makeOffer } from "./agent-instances";
import { makeControlPlaneClient, type WorkerClientError } from "./client";
import type { WorkerRuntimeConfig } from "./runtime-config";
import { mediaCapabilities } from "./media";
import { thisHost } from "./oauth-driver";
import { startStudioWorker } from "./worker-loop";

/** Why a worker could not start; `message` says what to do about it. */
export class WorkerStartError extends Schema.TaggedError<WorkerStartError>()("WorkerStartError", {
  reason: Schema.Literals(["unreachable", "token_refused", "refused", "duplicate_workflow", "invalid_lanes"]),
  message: Schema.String,
}) {}

export interface R2Settings {
  readonly accountId: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/** Every worker can do these without being told to. The control plane has runs of them only when it is set to. */
const BUILT_IN_WORKFLOWS: ReadonlyArray<AnyWorkflow> = [improveInstructions];

/** What a worker takes when nobody says: steps ask for these by name in `needs`. */
const DEFAULT_LANES = "gpu:heavy=1,gpu:light=2,render=3,agent-bridge=4";

export interface WorkerOptions {
  /** The control plane's address. */
  readonly url: string;
  /** The worker token. A control plane on loopback may ask for none. */
  readonly token?: string | undefined;
  /** The workflows this worker carries out. */
  readonly workflows: ReadonlyArray<AnyWorkflow>;
  /**
   * What it can do and how much of each at once, like "gpu=1,agent=4"; DEFAULT_LANES when absent. The
   * lane "agent", or "agent-bridge", is for all agents together.
   */
  readonly lanes?: string | undefined;
  /** Shown in the workbench, and part of the worker's id: give two workers on one machine different names. */
  readonly name?: string | undefined;
  /** What else its steps may ask for, without a limit. */
  readonly capabilities?: ReadonlyArray<string> | undefined;
  /** The control plane's artifacts folder, when this machine shares it. Otherwise files are sent over HTTP. */
  readonly artifactsRoot?: string | undefined;
  /** Replaces the id made from the host and the name. It must stay the same across restarts. */
  readonly id?: string | undefined;
  readonly hostSlug?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  /** How often a held run's lease is renewed, which is also how soon a cancellation is noticed; 30 seconds by default. */
  readonly leaseRenewIntervalMs?: number | undefined;
  readonly shutdownGraceMs?: number | undefined;
  /** Where files go when this worker has its own way into R2. */
  readonly r2?: R2Settings | undefined;
  /** The providers of images, video and audio its steps can use, each with its key. `mediaFromEnv` finds them in an environment. */
  readonly media?: ReadonlyArray<MediaProvider> | undefined;
  /** Told once the worker is registered and takes work; a line is logged when nobody asks. */
  readonly onStarted?: ((worker: StartedWorker) => void) | undefined;
}

export interface StartedWorker {
  readonly workerId: string;
  /** `name@version` of each workflow it was given. */
  readonly workflows: ReadonlyArray<string>;
  /** Each lane as `capability=max`. */
  readonly lanes: ReadonlyArray<string>;
  readonly capabilities: ReadonlyArray<string>;
}

export interface Worker {
  /** Works until interrupted, then finishes or hands back what it holds before the interruption ends. */
  readonly run: () => Effect.Effect<never, WorkerStartError>;
}

const slug = (text: string): string => text.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-+|-+$/g, "").slice(0, 40);

const startError =
  (url: string) =>
  ({ status, message }: WorkerClientError): WorkerStartError =>
    status === undefined
      ? new WorkerStartError({ reason: "unreachable", message: `No control plane answers at ${url} (${message})` })
      : status === 401
        ? new WorkerStartError({ reason: "token_refused", message: `The control plane at ${url} refused the worker token` })
        : new WorkerStartError({ reason: "refused", message: `The control plane at ${url} did not register this worker: ${message}` });

const runtimeOf = ({ artifactsRoot, r2, media }: WorkerOptions): WorkerRuntimeConfig => ({
  ...(artifactsRoot ? { artifactsRoot } : {}),
  ...(media ? { media } : {}),
  ...(r2 ? { r2AccountId: r2.accountId, r2Bucket: r2.bucket, r2AccessKeyId: r2.accessKeyId, r2SecretAccessKey: r2.secretAccessKey } : {}),
});

/** A worker on another engine than the SDK's, for tests. */
export const makeWorker = (options: WorkerOptions, engine: typeof runWorkflow): Worker => ({
  run: () =>
    Effect.gen(function* () {
      const { url, workflows, name, capabilities = [] } = options;
      const registry = yield* workflowRegistry([...workflows, ...BUILT_IN_WORKFLOWS]).pipe(
        Effect.mapError(({ message }) => new WorkerStartError({ reason: "duplicate_workflow", message })),
      );
      const parsed = parseLanes(options.lanes ?? DEFAULT_LANES);
      if (!parsed.ok) return yield* new WorkerStartError({ reason: "invalid_lanes", message: `Lanes: ${parsed.message}` });
      const { lanes } = parsed;
      const extra = [...new Set([...capabilities, ...mediaCapabilities(options.media)])].filter((capability) => !lanes.some((lane) => lane.capability === capability));
      const host = options.hostSlug ?? hostname();
      const workerId = options.id ?? `worker-${[slug(host.split(".")[0] ?? host), slug(name ?? "")].filter(Boolean).join("-")}`;
      const runtime = runtimeOf(options);
      const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;

      const client = makeControlPlaneClient({ baseUrl: url, bearerToken: options.token ?? "", workerId });
      const offer = makeOffer({
        client,
        host: thisHost(),
        lanes,
        others: extra,
        registerAgain: (capabilities) =>
          client.register({
            hostSlug: host,
            name: name ?? "Worker",
            capabilities: [...lanes.map(({ capability }) => capability), ...capabilities],
            maxConcurrency: lanes.reduce((sum, { max }) => sum + max, 0),
            version: "1.0.0",
            workflows: registry.keys,
            refresh: true,
          }),
      });
      yield* offer.look;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            startStudioWorker({
              controlPlaneUrl: url,
              bearerToken: options.token ?? "",
              workerId,
              hostSlug: host,
              name: name ?? "Worker",
              lanes,
              capabilities: offer.capabilities,
              workflows: registry,
              pollIntervalMs: options.pollIntervalMs ?? 3000,
              heartbeatIntervalMs,
              runtime,
              ...(options.leaseRenewIntervalMs === undefined ? {} : { leaseRenewIntervalMs: options.leaseRenewIntervalMs }),
              ...(options.shutdownGraceMs === undefined ? {} : { shutdownGraceMs: options.shutdownGraceMs }),
              runWorkflow: engine,
            }).pipe(Effect.mapError(startError(url))),
            (worker) => worker.stop(),
            // Registering is retried for a while, and must not hold up an interruption.
            { interruptible: true },
          );
          yield* offer.keepUp;
          yield* Effect.forkScoped(Effect.forever(Effect.delay(offer.keepUp, heartbeatIntervalMs)));
          const own = [...new Set(workflows.map(workflowKey))];
          if (options.onStarted) options.onStarted({ workerId, workflows: own, lanes: lanes.map(({ capability, max }) => `${capability}=${max}`), capabilities: [...offer.capabilities] });
          else yield* Effect.log(`Worker ${workerId} takes ${own.join(", ")} from ${url}`);
          return yield* Effect.never;
        }),
      );
    }),
});

/**
 * A worker for these workflows:
 *
 *     NodeRuntime.runMain(createWorker({ url, token, workflows: [article] }).run());
 */
export const createWorker = (options: WorkerOptions): Worker => makeWorker(options, runWorkflow);
