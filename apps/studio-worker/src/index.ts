/** The worker as a service: everything it needs comes from its environment and the plugin files on its disk. */
import { hostname } from "node:os";
import { resolve } from "node:path";
import { r2FromEnv } from "@tx-agent-kit/config";
import { createWorker, loadWorkflows, mediaFromEnv } from "@tx-agent-kit/worker";
import { Cause, Effect, Exit, Fiber, Option } from "effect";
import { lanesFromEnv, workerNumbersFromEnv } from "./settings";

const main = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const numbers = workerNumbersFromEnv(env);
    if (!numbers.ok) {
      return yield* Effect.fail({ message: `${numbers.invalid.join(", ")} must be a whole number (see the minimums in settings.ts)` });
    }
    const { pollIntervalMs, heartbeatIntervalMs } = numbers.values;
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
      lanes: lanesFromEnv(env),
      artifactsRoot: env["FACTORIFY_ARTIFACTS_ROOT"],
      r2: r2FromEnv(env),
      media: mediaFromEnv(env),
      pollIntervalMs,
      heartbeatIntervalMs,
      onStarted: ({ workerId, workflows: registered }) =>
        process.stdout.write(`Factorify Studio Worker ${workerId} connected outbound to ${url} (workflows: ${registered.join(", ") || "none"})\n`),
    });
    const running = yield* Effect.forkDetach(worker.run());
    const shutdown = () => running.interruptUnsafe();
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    return yield* Fiber.join(running);
  });

void Effect.runPromiseExit(main(process.env)).then((exit) => {
  // Told to stop. Whatever is still open must not keep the process alive.
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return process.exit(0);
  const why = Option.match(Exit.findErrorOption(exit), { onSome: ({ message }) => message, onNone: () => Cause.pretty(exit.cause) });
  return process.stderr.write(`Factorify Studio Worker failed: ${why}\n`, () => process.exit(1));
});
