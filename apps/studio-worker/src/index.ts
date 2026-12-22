import { hostname } from "node:os";
import { resolve } from "node:path";
import { Effect, Exit, Fiber, Option } from "effect";
import { importPluginFiles } from "@tx-agent-kit/application/control-plane/worker";
import { createWorker } from "./create-worker";
import { lanesFromEnv, missingR2Settings, runtimeFromEnv, workerNumbersFromEnv } from "./settings";
import { workflowsOf } from "./plugin-workflows";

export { createWorker, type Worker, type WorkerOptions, WorkerStartError } from "./create-worker";
export { workflowsOf } from "./plugin-workflows";
export { missingR2Settings, runtimeFromEnv, workerNumbersFromEnv } from "./settings";
export { startStudioWorker } from "./worker-loop";

/** The worker as a service: everything it needs comes from its environment and the plugin files on its disk. */
const main = (env: Readonly<Record<string, string | undefined>>): Effect.Effect<void> =>
  Effect.gen(function* () {
    const refuse = (why: string) =>
      Effect.sync(() => {
        process.stderr.write(`Factorify Studio Worker not started: ${why}\n`);
        process.exitCode = 1;
      });
    const numbers = workerNumbersFromEnv(env);
    if (!numbers.ok) return yield* refuse(`${numbers.invalid.join(", ")} must be a whole number (see the minimums in settings.ts)`);
    const lanes = lanesFromEnv(env, numbers.values.maxRenderConcurrency);
    if (!lanes.ok) return yield* refuse(`FACTORIFY_LANES: ${lanes.message}`);
    const missingR2 = missingR2Settings(env);
    if (missingR2.length > 0) {
      // A run without a plan or workflow can only be published to R2: claiming one would fail it and empty the queue.
      process.stderr.write(`Factorify Studio Worker claims only runs with a workflow or a stage plan: missing ${missingR2.join(", ")}\n`);
    }

    const files = yield* importPluginFiles(env["FACTORIFY_VERTICALS_DIR"] ?? resolve(process.cwd(), "verticals"));
    for (const { problem } of files) if (problem !== undefined) yield* Effect.logError(problem);
    const host = hostname();
    const url = env["FACTORIFY_CONTROL_PLANE_URL"] ?? "http://127.0.0.1:4310";
    const running = Effect.runFork(
      createWorker({
        url,
        token: env["FACTORIFY_WORKER_TOKEN"] ?? "",
        id: env["FACTORIFY_WORKER_ID"] ?? `studio-${host.split(".")[0]}`,
        name: env["FACTORIFY_WORKER_NAME"] ?? "Compute Worker",
        hostSlug: env["FACTORIFY_HOST_SLUG"] ?? host,
        workflows: workflowsOf(files),
        lanes: lanes.lanes,
        pollIntervalMs: numbers.values.pollIntervalMs,
        heartbeatIntervalMs: numbers.values.heartbeatIntervalMs,
        runtime: runtimeFromEnv(env),
        onStarted: ({ workerId, workflows }) =>
          void Effect.runFork(Effect.log(`Factorify Studio Worker ${workerId} connected outbound to ${url} (workflows: ${workflows.join(", ") || "none"})`)),
      }).run(),
    );
    const shutdown = () => void Effect.runFork(Fiber.interrupt(running));
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    const error = Exit.findErrorOption(yield* Fiber.await(running));
    if (Option.isSome(error)) yield* refuse(error.value.message);
    // The worker has stopped; whatever is still open must not keep its process alive.
    process.exit();
  });

const startedAsProgram = Boolean(
  process.argv[1] &&
    (resolve(process.argv[1]).endsWith("/apps/studio-worker/src/index.ts") || resolve(process.argv[1]).endsWith("/studio-worker.mjs")),
);
if (startedAsProgram) void Effect.runPromise(main(process.env));
