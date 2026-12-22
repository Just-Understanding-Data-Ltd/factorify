/** `factorify worker start`: this machine as a worker, in the foreground until it is stopped. */
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { NodeFileSystem } from "@effect/platform-node";
import { controlPlaneContracts as cp, makeControlPlaneClient } from "@tx-agent-kit/application/control-plane/catalog";
import { CLI_AGENT_PROVIDERS } from "@tx-agent-kit/application/control-plane/worker";
import { defaultFactorifyConfig, parseFactorifyConfigToml } from "@tx-agent-kit/config";
import { createWorker, loadWorkflows, type WorkerStartError } from "@tx-agent-kit/worker";
import { Cause, Effect, FileSystem, Option } from "effect";
import { readFlags } from "./flags";

export interface WorkerCommandContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The control plane the other commands talk to. */
  readonly baseUrl: string;
  readonly print: (line: string) => void;
  /** Without it the worker runs until its process ends. */
  readonly stop?: AbortSignal;
}

interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const HEALTH_TIMEOUT_MS = 5_000;

const OPTIONS = ["url", "token", "verticals", "lanes", "name", "artifacts-root"] as const;

const usage = [
  "Usage: factorify worker start [options]",
  "",
  "Does the work of a control plane's runs on this machine, until you stop it.",
  "",
  "  --url <url>              The control plane. Default: FACTORIFY_URL, FACTORIFY_CONTROL_PLANE_URL or http://127.0.0.1:4310",
  "  --verticals <folder>     Where your workflows are. Default: FACTORIFY_VERTICALS_DIR or ./verticals",
  "  --lanes <lanes>          How much it does at once, like gpu=1,agent=4. Default: FACTORIFY_LANES or the built-in ones",
  "  --name <name>            Give two workers on one machine different names",
  "  --artifacts-root <path>  The control plane's artifacts folder, when this machine shares it. Default:",
  "                           FACTORIFY_ARTIFACTS_ROOT; without either, finished files are sent to the control plane",
  "",
  "Set the worker token as FACTORIFY_WORKER_TOKEN, or in the file that secrets_env_path names in config.toml.",
  "--token <token> works too, but anyone on this machine can read it in the process list.",
].join("\n");

interface WorkerToken {
  readonly value: string;
  /** Where it was found, for the message when it is refused. */
  readonly source: string;
}

/** The token in the settings file's `secrets_env_path`, for a machine set up once and started without a prepared shell. */
const tokenFromConfig = Effect.fnUntraced(function* (env: WorkerCommandContext["env"]) {
  const fs = yield* FileSystem.FileSystem;
  const atHome = (path: string) => path.replace(/^~(?=\/)/, homedir());
  const configPath = atHome(env["FACTORIFY_CONFIG_PATH"] || defaultFactorifyConfig.controlPlane.configTomlPath);
  const config = (yield* fs.exists(configPath)) ? parseFactorifyConfigToml(yield* fs.readFileString(configPath)) : defaultFactorifyConfig;
  const secretsPath = atHome(config.controlPlane.secretsEnvPath);
  if (!(yield* fs.exists(secretsPath))) return undefined;
  const value = parseEnv(yield* fs.readFileString(secretsPath))["FACTORIFY_WORKER_TOKEN"];
  return value ? { value, source: secretsPath } : undefined;
});

const findToken = (flag: string | undefined, env: WorkerCommandContext["env"], print: (line: string) => void) => {
  const given = env["FACTORIFY_WORKER_TOKEN"];
  if (flag) return Effect.succeed<WorkerToken>({ value: flag, source: "--token" });
  if (given) return Effect.succeed<WorkerToken>({ value: given, source: "FACTORIFY_WORKER_TOKEN" });
  return tokenFromConfig(env).pipe(
    // A control plane on this machine may ask for no token, so a broken settings file does not stop the worker.
    Effect.catchCause((cause) => Effect.as(Effect.sync(() => print(`Warning: no worker token from the settings: ${Cause.pretty(cause).split("\n")[0]}`)), undefined)),
  );
};

/** The agent programs a shell on this machine would find, and the ones it would not. */
const findAgents = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const dirs = path.split(delimiter).filter(Boolean);
  const found: Array<string> = [];
  const missing: Array<string> = [];
  for (const { bin } of CLI_AGENT_PROVIDERS) {
    const at = yield* Effect.findFirst(dirs, (dir) => fs.exists(join(dir, bin)).pipe(Effect.orElseSucceed(() => false)));
    (Option.isSome(at) ? found : missing).push(bin);
  }
  return { found, missing };
});

const refusal = (error: WorkerStartError, url: string, token: WorkerToken | undefined): string =>
  error.reason === "token_refused"
    ? `${token ? `${error.message} from ${token.source}` : `The control plane at ${url} asks for a worker token, and none is set`}. Set FACTORIFY_WORKER_TOKEN to the token it was started with, or to one from 'factorify cp serviceAccounts.create --name <name> --role worker'.`
    : error.message;

const start = Effect.fnUntraced(function* (flags: ReadonlyMap<string, string>, { env, baseUrl, print }: WorkerCommandContext) {
  const fs = yield* FileSystem.FileSystem;
  const url = (flags.get("url") ?? baseUrl).replace(/\/$/, "");
  if (!URL.canParse(url)) return yield* Effect.fail(`Not a URL: ${url}. The control plane's address looks like http://127.0.0.1:4310`);

  const folder = resolve(flags.get("verticals") ?? env["FACTORIFY_VERTICALS_DIR"] ?? "verticals");
  if (!(yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* Effect.fail(`No folder ${folder}. Start in your project, or say where your workflows are with --verticals.`);
  }
  const { workflows, problems } = yield* loadWorkflows(folder);
  if (workflows.length === 0) {
    return yield* Effect.fail([`No workflows found in ${folder}. A plugin is <folder>/<name>/index.ts. (Factories made of JSON stages need 'pnpm factorify:worker'.)`, ...problems].join("\n"));
  }
  for (const problem of problems) print(`Warning: ${problem}`);

  // Registering tries for minutes, for a worker that starts before its control plane. A person wants to know now.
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

  const { found: agents, missing } = yield* findAgents(env["PATH"] ?? "");
  if (agents.length === 0) print(`Warning: no agent program found on PATH (${missing.join(", ")}). Steps that ask an agent will fail here.`);
  else if (missing.length > 0) print(`Not on PATH, so steps that ask for them will fail here: ${missing.join(", ")}`);

  const token = yield* findToken(flags.get("token"), env, print);
  const artifactsRoot = flags.get("artifacts-root") ?? env["FACTORIFY_ARTIFACTS_ROOT"];
  return yield* createWorker({
    url,
    token: token?.value,
    workflows,
    lanes: flags.get("lanes") ?? (env["FACTORIFY_LANES"]?.trim() || undefined),
    name: flags.get("name"),
    artifactsRoot: artifactsRoot ? resolve(artifactsRoot) : undefined,
    onStarted: (worker) =>
      print(`Worker ${worker.workerId} takes ${worker.workflows.join(", ")} from ${url} (lanes: ${worker.lanes.join(", ")}; agents: ${agents.join(", ") || "none"}). Ctrl-C stops it.`),
  })
    .run()
    .pipe(Effect.mapError((error) => refusal(error, url, token)));
});

/** Run `factorify worker ...`. Starting a worker answers only when it was stopped or could not start. */
export const runWorkerCommand = async (args: ReadonlyArray<string>, context: WorkerCommandContext): Promise<CommandResult> => {
  const [command, ...rest] = args;
  const mistake = (message: string): CommandResult => ({ exitCode: 2, stdout: "", stderr: `${message}\n${usage}\n` });
  if (args.length === 0 || args.some((arg) => arg === "--help" || arg === "-h") || command === "help") {
    return { exitCode: 0, stdout: `${usage}\n`, stderr: "" };
  }
  if (command !== "start") return mistake(`Unknown worker command: ${command}`);
  const flags = readFlags(rest);
  if (!flags.ok) return mistake(flags.message);
  const unknown = [...flags.values.keys()].find((name) => !OPTIONS.some((option) => option === name));
  if (unknown !== undefined) return mistake(`Unknown option: --${unknown}`);

  const { stop } = context;
  const stopped = Effect.callback<CommandResult>((resume) => {
    const answer = () => resume(Effect.succeed({ exitCode: 0, stdout: "Worker stopped\n", stderr: "" }));
    if (stop?.aborted) answer();
    else stop?.addEventListener("abort", answer, { once: true });
  });
  return Effect.runPromise(
    start(flags.values, context).pipe(
      Effect.catch((message) => Effect.succeed<CommandResult>({ exitCode: 1, stdout: "", stderr: `Worker not started: ${message}\n` })),
      // The worker has finished or handed back its runs by the time the race answers.
      Effect.raceFirst(stopped),
      Effect.provide(NodeFileSystem.layer),
    ),
  );
};
