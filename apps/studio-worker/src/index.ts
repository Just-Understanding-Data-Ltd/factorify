/** The worker as a service: everything it needs comes from its environment and the plugin files on its disk. */
import { hostname } from "node:os";
import { resolve } from "node:path";
import { createWorker, loadWorkflows } from "@tx-agent-kit/worker";
import { Effect, Exit, Fiber, Option } from "effect";
import { lanesFromEnv, missingR2Settings, r2FromEnv, workerNumbersFromEnv } from "./settings";

const main = (env: Readonly<Record<string, string | undefined>>): Effect.Effect<void> =>
  Effect.gen(function* () {
    const refuse = (why: string) =>
      Effect.sync(() => {
        process.stderr.write(`Factorify Studio Worker not started: ${why}\n`);
        process.exitCode = 1;
      });
    const numbers = workerNumbersFromEnv(env);
    if (!numbers.ok) return yield* refuse(`${numbers.invalid.join(", ")} must be a whole number (see the minimums in settings.ts)`);
    const { maxRenderConcurrency, pollIntervalMs, heartbeatIntervalMs } = numbers.values;
    const missingR2 = missingR2Settings(env);
    if (missingR2.length > 0) {
      process.stderr.write(`Factorify Studio Worker claims only runs with a workflow or a stage plan: missing ${missingR2.join(", ")}\n`);
    }
    const { workflows, problems } = yield* loadWorkflows(env["FACTORIFY_VERTICALS_DIR"] ?? resolve(process.cwd(), "verticals"));
    for (const problem of problems) yield* Effect.logError(problem);

    const url = env["FACTORIFY_CONTROL_PLANE_URL"] ?? "http://127.0.0.1:4310";
    const host = hostname();
    const worker = createWorker({
      url,
      token: env["FACTORIFY_WORKER_TOKEN"],
      id: env["FACTORIFY_WORKER_ID"] ?? `studio-${host.split(".")[0]}`,
      name: env["FACTORIFY_WORKER_NAME"] ?? "Compute Worker",
      hostSlug: env["FACTORIFY_HOST_SLUG"] ?? host,
      workflows,
      lanes: lanesFromEnv(env, maxRenderConcurrency),
      artifactsRoot: env["FACTORIFY_ARTIFACTS_ROOT"],
      r2: r2FromEnv(env),
      elevenLabsApiKey: env["ELEVENLABS_API_KEY"],
      pollIntervalMs,
      heartbeatIntervalMs,
      onStarted: ({ workerId, workflows: registered }) =>
        process.stdout.write(`Factorify Studio Worker ${workerId} connected outbound to ${url} (workflows: ${registered.join(", ") || "none"})\n`),
    });
    const running = yield* Effect.forkDetach(worker.run());
    const shutdown = () => void Effect.runFork(Fiber.interrupt(running));
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    const error = Exit.findErrorOption(yield* Fiber.await(running));
    if (Option.isSome(error)) yield* refuse(error.value.message);
  });

// Whatever is still open once the worker has stopped must not keep its process alive.
void Effect.runPromise(main(process.env)).finally(() => process.exit());
