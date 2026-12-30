/** `factorify worker start`: this machine as a worker, in the foreground until it is stopped. */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { controlPlaneContracts as cp, makeControlPlaneClient } from "@factorify/application/control-plane/catalog";
import { atHome, codeVersion, CONTROL_PLANE_DEFAULTS, defaultFactorifyConfig, parseFactorifyConfigToml, r2FromEnv } from "@factorify/config";
import { createWorker, findAgents, loadWorkflows, mediaFromEnv, parseWorkerQueues, type WorkerStartError } from "@factorify/worker";
import { Cause, Effect, FileSystem } from "effect";
import { endWhenBlocked } from "./blocked-watch";
import { type Command, type CommandContext, misuse, printed, refuse } from "./commands/command";
import { isThere } from "./machine/files";

const HEALTH_TIMEOUT_MS = 5_000;

const usage = [
  "Usage: factorify worker start [options]",
  "",
  "Does the work of a control plane's runs on this machine, until you stop it.",
  "",
  "  --url <url>              The control plane. Default: FACTORIFY_URL, FACTORIFY_CONTROL_PLANE_URL or http://127.0.0.1:4310",
  "  --verticals <folder>     Where your workflows are. Default: FACTORIFY_VERTICALS_DIR or ./verticals",
  "  --queues <queues>        How much of each kind of work it does at once, and what that uses up: gpu, general or provider.",
  "                           Like film=2@gpu:20gb,agent=4,render=3. Default: FACTORIFY_QUEUES or the built-in ones",
  "  --name <name>            Give two workers on one machine different names. Default: FACTORIFY_WORKER_NAME",
  "  --artifacts-root <path>  The control plane's artifacts folder, when this machine shares it. Default:",
  "                           FACTORIFY_ARTIFACTS_ROOT; without either, finished files are sent to the control plane",
  "",
  "Set the worker token as FACTORIFY_WORKER_TOKEN, or in the file that secrets_env_path names in config.toml.",
  "--token <token> works too, but anyone on this machine can read it in the process list.",
  "Set R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY to send finished files straight to R2.",
  "Set ELEVENLABS_API_KEY for steps that make speech, sound effects or music.",
  "FACTORIFY_WORKER_ID and FACTORIFY_HOST_SLUG replace the worker's id and the machine's name, FACTORIFY_POLL_MS and",
  "FACTORIFY_HEARTBEAT_MS how often it asks for work and says that it is alive. A worker that the code of a workflow has",
  "blocked for ten minutes ends itself, so that a service manager starts it again: FACTORIFY_BLOCKED_MS is another time.",
  "",
  "It ends with 1 when it cannot start, also when no control plane answers yet, so that a service manager starts it again.",
];

interface WorkerToken {
  readonly value: string;
  /** Where it was found, for the message when it is refused. */
  readonly source: string;
}

/** The token in the settings file's `secrets_env_path`, for a machine set up once and started without a prepared shell. */
const tokenFromConfig = Effect.fnUntraced(function* (env: CommandContext["env"], home: string) {
  const fs = yield* FileSystem.FileSystem;
  const configPath = atHome(env["FACTORIFY_CONFIG_PATH"] || CONTROL_PLANE_DEFAULTS.configPath, home);
  const config = (yield* fs.exists(configPath)) ? parseFactorifyConfigToml(yield* fs.readFileString(configPath)) : defaultFactorifyConfig;
  const secretsPath = atHome(config.controlPlane.secretsEnvPath, home);
  if (!(yield* fs.exists(secretsPath))) return undefined;
  const value = parseEnv(yield* fs.readFileString(secretsPath))["FACTORIFY_WORKER_TOKEN"];
  return value ? { value, source: secretsPath } : undefined;
});

/** The token of a worker with these settings. */
export const findToken = (env: CommandContext["env"], print: (line: string) => void, home = homedir()) => {
  const given = env["FACTORIFY_WORKER_TOKEN"];
  if (given) return Effect.succeed<WorkerToken>({ value: given, source: "FACTORIFY_WORKER_TOKEN" });
  return tokenFromConfig(env, home).pipe(
    // A control plane on this machine may ask for no token, so a broken settings file does not stop the worker.
    Effect.catchCause((cause) => Effect.as(Effect.sync(() => print(`Warning: no worker token from the settings: ${Cause.pretty(cause).split("\n")[0]}`)), undefined)),
  );
};

/** Half of the shortest `lease_reclaim_ttl_sec`: a worker that is quiet for longer than that setting loses its runs. */
const LONGEST_HEARTBEAT_MS = 30_000;
/** Longer than any code of a workflow should compute without a pause. The worker's runs went to others long before. */
const BLOCKED_AFTER_MS = 10 * 60_000;

/** An interval from the environment. Blank leaves it to the worker; a typo must not make it ask without a pause, or be quiet for so long that it counts as gone. */
const intervalFrom = (env: CommandContext["env"], name: string, least: number, most = Number.MAX_SAFE_INTEGER) => {
  const text = env[name]?.trim();
  if (!text) return Effect.succeed(undefined);
  const ms = /^\d+$/.test(text) ? Number(text) : 0;
  const allowed = most === Number.MAX_SAFE_INTEGER ? `${least} or more` : `from ${least} to ${most}`;
  return ms >= least && ms <= most ? Effect.succeed(ms) : Effect.fail(`${name} must be a whole number of milliseconds, ${allowed}`);
};

const refusal = (error: WorkerStartError, url: string, token: WorkerToken | undefined): string =>
  error.reason === "token_refused"
    ? `${token ? `${error.message} from ${token.source}` : `The control plane at ${url} asks for a worker token, and none is set`}. Set FACTORIFY_WORKER_TOKEN to the token it was started with, or to one from 'pnpm factorify cp serviceAccounts.create --name <name> --role worker'.`
    : error.message;

const start = Effect.fnUntraced(function* (flags: ReadonlyMap<string, string>, { env, plane, machine, print }: CommandContext) {
  const url = (flags.get("url") ?? plane.baseUrl).replace(/\/$/, "");
  if (!URL.canParse(url)) return yield* Effect.fail(`Not a URL: ${url}. The control plane's address looks like http://127.0.0.1:4310`);

  const pollIntervalMs = yield* intervalFrom(env, "FACTORIFY_POLL_MS", 250);
  const heartbeatIntervalMs = yield* intervalFrom(env, "FACTORIFY_HEARTBEAT_MS", 1000, LONGEST_HEARTBEAT_MS);

  const blockedAfterMs = (yield* intervalFrom(env, "FACTORIFY_BLOCKED_MS", 1000)) ?? BLOCKED_AFTER_MS;

  if (env["FACTORIFY_LANES"]?.trim()) return yield* Effect.fail("FACTORIFY_LANES is now FACTORIFY_QUEUES. Rename it where you set it.");
  const queuesText = flags.get("queues") ?? (env["FACTORIFY_QUEUES"]?.trim() || undefined);
  const queues = queuesText === undefined ? undefined : parseWorkerQueues(queuesText);
  if (queues?.ok === false) return yield* Effect.fail(`Worker queues: ${queues.message}`);

  const name = flags.get("name") ?? (env["FACTORIFY_WORKER_NAME"] || undefined);
  const id = env["FACTORIFY_WORKER_ID"] || undefined;
  // Its id has nothing else of the name, so two such workers would be one.
  if (id === undefined && name !== undefined && !/[a-z\d]/i.test(name)) return yield* Effect.fail(`The name "${name}" needs a letter from a to z or a digit`);

  const folder = resolve(flags.get("verticals") ?? (env["FACTORIFY_VERTICALS_DIR"] || "verticals"));
  if (!(yield* isThere(folder))) {
    return yield* Effect.fail(`No folder ${folder}. Start in your project, or say where your workflows are with --verticals.`);
  }
  const { workflows, supervised, problems } = yield* loadWorkflows(folder);
  if (workflows.length === 0) {
    return yield* Effect.fail([`No workflows found in ${folder}. A plugin is <folder>/<name>/index.ts.`, ...problems].join("\n"));
  }
  for (const problem of problems) print(`Warning: ${problem}`);

  // Registering tries for minutes. A person wants to know now, and a service manager starts it again anyway.
  yield* makeControlPlaneClient({ baseUrl: url })
    .call(cp.admin.checkHealth, {}, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
    .pipe(
      Effect.catch((error) =>
        error.reason === "transport"
          ? Effect.fail(`No control plane answers at ${url} (${error.message}). Start it, or give its address with --url or FACTORIFY_URL.`)
          : // Anything that answers is asked again, and says what is wrong, when the worker registers.
            Effect.void,
      ),
    );

  const { found: agents, missing } = yield* findAgents(env);
  if (agents.length === 0) print(`Warning: no agent program found on PATH (${missing.join(", ")}). Runs that ask an agent wait for a worker that has one.`);
  else if (missing.length > 0) print(`Not on PATH, so runs that ask for them wait for a worker that has them: ${missing.join(", ")}`);

  const typed = flags.get("token");
  const token = typed ? { value: typed, source: "--token" } : yield* findToken(env, print);
  const artifactsRoot = flags.get("artifacts-root") ?? env["FACTORIFY_ARTIFACTS_ROOT"];
  yield* endWhenBlocked(blockedAfterMs);
  return yield* createWorker({
    url,
    token: token?.value,
    workflows,
    supervised,
    queues: queues?.settings,
    id,
    name,
    hostSlug: env["FACTORIFY_HOST_SLUG"] || undefined,
    version: codeVersion(machine.checkout),
    pollIntervalMs,
    heartbeatIntervalMs,
    artifactsRoot: artifactsRoot ? resolve(atHome(artifactsRoot)) : undefined,
    r2: r2FromEnv(env),
    media: mediaFromEnv(env),
    onStarted: (worker) => {
      for (const warning of worker.warnings) print(`Warning: ${warning}`);
      const what = [`queues: ${worker.queues.join(", ")}`, `agents: ${agents.join(", ") || "none"}`, ...(supervised.length === 0 ? [] : [`supervisors of: ${supervised.map(({ id }) => id).join(", ")}`])];
      print(`Worker ${worker.workerId} takes ${worker.workflows.join(", ")} from ${url} (${what.join("; ")}). Ctrl-C stops it.`);
    },
  })
    .run()
    .pipe(Effect.mapError((error) => (error.reason === "outdated" ? refuse(`Worker stopped: ${error.message}`) : refusal(error, url, token))));
});

export const worker: Command = {
  usage,
  takes: { words: [0, 1], values: ["url", "token", "verticals", "queues", "name", "artifacts-root"], switches: [] },
  // By then it has finished or handed back its runs.
  stopped: printed("Worker stopped"),
  run: ({ words: [word], values }, context) => {
    if (word === "help" || (word === undefined && values.size === 0)) return Effect.succeed(printed(usage.join("\n")));
    if (word !== "start") return Effect.fail(misuse(word === undefined ? "To start a worker: factorify worker start" : `Unknown worker command: ${word}`));
    return Effect.mapError(Effect.scoped(start(values, context)), (why) => (typeof why === "string" ? refuse(`Worker not started: ${why}`) : why));
  },
};
