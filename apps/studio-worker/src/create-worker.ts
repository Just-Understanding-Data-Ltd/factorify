/** A worker as a value: what a script, the CLI and this package's own program all start. */
import { hostname } from "node:os";
import { type Lane, parseLanes } from "@tx-agent-kit/application/control-plane/worker";
import { Effect, Schema } from "effect";
import type { WorkerClientError } from "./client";
import { r2ConfigOf, type WorkerRuntimeConfig } from "./executors";
import { type AnyWorkflow, type runWorkflow, workflowRegistry } from "./sdk-pending";
import { defaultRuntime, lanesFromEnv } from "./settings";
import { startStudioWorker } from "./worker-loop";

/** Why a worker could not start; `message` says what to do about it. */
export class WorkerStartError extends Schema.TaggedError<WorkerStartError>()("WorkerStartError", {
  reason: Schema.Literals(["unreachable", "token_refused", "refused", "duplicate_workflow", "invalid_lanes"]),
  message: Schema.String,
}) {}

export interface WorkerOptions {
  /** The control plane's address. */
  readonly url: string;
  /** The worker token. A control plane on loopback may ask for none. */
  readonly token?: string | undefined;
  /** The workflows this worker carries out. */
  readonly workflows: ReadonlyArray<AnyWorkflow>;
  /** What it can do and how much of each at once, like "gpu=1,agent=4"; the built-in lanes by default. */
  readonly lanes?: string | ReadonlyArray<Lane> | undefined;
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
  readonly shutdownGraceMs?: number | undefined;
  /** R2 and scratch folders; see runtimeFromEnv. */
  readonly runtime?: WorkerRuntimeConfig | undefined;
  /** Runs one attempt of a workflow; the SDK's engine unless a test gives another. */
  readonly runWorkflow?: typeof runWorkflow | undefined;
  /** Told once the worker is registered and takes work; a line is logged when nobody asks. */
  readonly onStarted?: ((worker: StartedWorker) => void) | undefined;
}

export interface StartedWorker {
  readonly workerId: string;
  /** `name@version` of each workflow. */
  readonly workflows: ReadonlyArray<string>;
  readonly lanes: ReadonlyArray<Lane>;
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

export const createWorker = (options: WorkerOptions): Worker => ({
  run: () =>
    Effect.gen(function* () {
      const { url, workflows, name, capabilities = [] } = options;
      const registry = yield* workflowRegistry(workflows).pipe(
        Effect.mapError(({ message }) => new WorkerStartError({ reason: "duplicate_workflow", message })),
      );
      const parsed = typeof options.lanes === "string" ? parseLanes(options.lanes) : options.lanes ? { ok: true as const, lanes: options.lanes } : lanesFromEnv({}, 3);
      if (!parsed.ok) return yield* new WorkerStartError({ reason: "invalid_lanes", message: `Lanes: ${parsed.message}` });
      const { lanes } = parsed;
      const extra = [...new Set(capabilities)].filter((capability) => !lanes.some((lane) => lane.capability === capability));
      const host = options.hostSlug ?? hostname();
      const workerId = options.id ?? `worker-${[slug(host.split(".")[0] ?? host), slug(name ?? "")].filter(Boolean).join("-")}`;
      const runtime: WorkerRuntimeConfig = {
        ...(options.runtime ?? defaultRuntime),
        ...(options.artifactsRoot === undefined ? {} : { artifactsRoot: options.artifactsRoot }),
      };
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
              capabilities: extra,
              workflows: registry,
              // The built-in render path can only publish to R2.
              unplannedRuns: r2ConfigOf(runtime) !== null,
              pollIntervalMs: options.pollIntervalMs ?? 3000,
              heartbeatIntervalMs: options.heartbeatIntervalMs ?? 15_000,
              runtime,
              ...(options.shutdownGraceMs === undefined ? {} : { shutdownGraceMs: options.shutdownGraceMs }),
              ...(options.runWorkflow === undefined ? {} : { runWorkflow: options.runWorkflow }),
            }).pipe(Effect.mapError(startError(url))),
            (worker) => worker.stop(),
            // Registering is retried for a while, and must not hold up an interruption.
            { interruptible: true },
          );
          if (options.onStarted) options.onStarted({ workerId, workflows: registry.keys, lanes, capabilities: extra });
          else yield* Effect.log(`Worker ${workerId} takes ${registry.keys.join(", ")} from ${url}`);
          return yield* Effect.never;
        }),
      );
    }),
});
