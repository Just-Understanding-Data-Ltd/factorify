/** `factorify install` and `factorify uninstall`: this checkout's control plane or a worker, kept running by launchd or systemd. */
import { isAbsolute, join } from "node:path";
import { listed } from "@factorify/application/control-plane/schemas";
import { atHome, codeVersion, CONTROL_PLANE_DEFAULTS } from "@factorify/config";
import { parseWorkerQueues } from "@factorify/worker";
import { Effect, FileSystem, Option } from "effect";
import type { CommandLine } from "../flags";
import { buildPage, usePage } from "../machine/checkout";
import { envFileOf, SETTINGS, writeEnvFile } from "../machine/env-file";
import { isThere } from "../machine/files";
import { type Machine, mustRun } from "../machine/machine";
import { readSettings, type Role, type Settings } from "../machine/processes";
import { bringUp, drain, giveBack, resume, type Running, type RunningWorker, runningOf, signOf, untilIdle } from "../machine/running";
import { readServiceFile } from "../machine/service-files";
import { findServices, serviceManager } from "../machine/services";
import { type Command, type CommandContext, type CommandFailure, misuse, printed, refuse } from "./command";
import { describeFleet } from "./status";
import { table } from "./table";

/** What can be typed, whose it is, the setting that it stands for, and what is wrong with a value. */
const FLAGS: ReadonlyArray<{ readonly flag: string; readonly role: Role; readonly setting: string; readonly problem: (value: string) => string | undefined }> = [
  {
    flag: "port",
    role: "control-plane",
    setting: "FACTORIFY_PORT",
    problem: (value) => (/^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) < 65_536 ? undefined : "--port takes a number from 1 to 65535"),
  },
  {
    flag: "url",
    role: "worker",
    setting: "FACTORIFY_CONTROL_PLANE_URL",
    problem: (value) => (/^https?:\/\/./.test(value) && URL.canParse(value) ? undefined : "--url takes an address like http://127.0.0.1:4310"),
  },
  {
    flag: "queues",
    role: "worker",
    setting: "FACTORIFY_QUEUES",
    problem: (value) => {
      const queues = parseWorkerQueues(value);
      return queues.ok ? undefined : `--queues: ${queues.message}`;
    },
  },
  {
    flag: "name",
    role: "worker",
    setting: "FACTORIFY_WORKER_NAME",
    // It is part of the names of its files.
    problem: (value) => (/^[a-z\d][a-z\d-]*$/i.test(value) ? undefined : "--name takes letters, digits and dashes"),
  },
];

/** Which of the two is meant, and the settings that were typed. */
const readLine = Effect.fnUntraced(function* ({ words: [word], values }: CommandLine) {
  if (word !== "control-plane" && word !== "worker") return yield* misuse("Say which: control-plane or worker");
  const role: Role = word;
  const typed: Record<string, string> = {};
  for (const { flag, role: whose, setting, problem } of FLAGS) {
    const value = values.get(flag);
    if (value === undefined) continue;
    const wrong = role === whose ? problem(value) : `--${flag} goes with ${whose === "worker" ? "a worker" : "the control plane"}`;
    if (wrong !== undefined) return yield* misuse(wrong);
    typed[setting] = value;
  }
  // A worker's id has no capitals, so names that differ only in those are one worker.
  return { role, typed, name: typed["FACTORIFY_WORKER_NAME"]?.toLowerCase() };
});

const uninstallCommand = (role: Role, name: string | undefined): string => `pnpm factorify uninstall ${role}${name === undefined ? "" : ` --name ${name}`}`;

const managerOf = Effect.fnUntraced(function* (machine: Machine, role: Role) {
  const none = refuse(`There is no launchd or systemd here to keep it running. Start it yourself: ${role === "worker" ? "pnpm factorify worker start" : "pnpm factorify:local"}`);
  const manager = serviceManager(machine);
  if (manager === undefined) return yield* none;
  // It may be there and not answer, as in a container.
  if (machine.platform === "linux" && (yield* machine.run("systemctl", ["--version"])).exitCode === 127) return yield* none;
  yield* manager.list;
  return manager;
});

/** The database file of a control plane with these settings. */
export const databaseOf = ({ home, checkout }: Machine, settings: Settings): string => {
  const path = atHome(settings["FACTORIFY_SQLITE_PATH"] || CONTROL_PLANE_DEFAULTS.sqlitePath, home);
  return isAbsolute(path) ? path : join(checkout, path);
};

/** The settings of a new service: what was typed, over what this shell has. */
const gather = Effect.fnUntraced(function* (role: Role, typed: Settings, { machine, env, plane }: CommandContext) {
  const found: Record<string, string | undefined> = { FACTORIFY_PORT: String(CONTROL_PLANE_DEFAULTS.port), ...env, FACTORIFY_CONTROL_PLANE_URL: plane.baseUrl, ...typed };
  // `pnpm factorify:local` keeps its runs in the checkout, and whoever tried that first looks for them here.
  const local = join(machine.checkout, ".factorify/local.db");
  if (!found["FACTORIFY_SQLITE_PATH"] && (yield* isThere(local)) && !(yield* isThere(databaseOf(machine, {})))) found["FACTORIFY_SQLITE_PATH"] = local;
  return Object.fromEntries(SETTINGS[role].flatMap((name) => (found[name] ? [[name, found[name]] as const] : [])));
});

/** Refuses what could never come up, with why. */
const checkPlane = Effect.fnUntraced(function* (running: Running) {
  const { baseUrl } = running.plane;
  const heard = yield* Effect.result(signOf(running));
  if (running.role === "control-plane") {
    if (heard._tag === "Failure" && heard.failure.code === "transport") return;
    return yield* refuse(`Something answers at ${baseUrl} already. Stop it, or give this one another port: --port <port>`);
  }
  if (heard._tag === "Success") {
    if (heard.success?.status !== "online") return;
    return yield* refuse(`${baseUrl} has a worker ${running.workerId} already, which is online. Give this one a name of its own: --name <name>`);
  }
  const { code, message } = heard.failure;
  if (code === "transport") return yield* refuse(message.replace(/\. Start it.*$/, ". Start it first, or say where it is: --url <url>"));
  if (code !== "unauthorized") return yield* heard.failure;
  return yield* refuse(
    `${baseUrl} asks for a worker's token. Set FACTORIFY_WORKER_TOKEN in this shell to the one that it was started with, or to one from: pnpm factorify cp serviceAccounts.create --name <name> --role worker`,
  );
});

/** The folders that programs are found in, without those that pnpm adds, and without the links that fnm makes for one shell. */
const lastingPath = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const folders = path.split(":").filter((folder) => isAbsolute(folder) && !folder.includes("/node_modules/"));
  const lasting = yield* Effect.forEach(folders, (folder) => (folder.includes("/fnm_multishells/") ? fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder)) : Effect.succeed(folder)));
  return [...new Set(lasting)].join(":");
});

export const install: Command = {
  usage: [
    "Usage: factorify install control-plane [--port <port>]",
    "       factorify install worker [--name <name>] [--url <url>] [--queues <queues>]",
    "",
    "Keeps the control plane, or a worker, running from this checkout: launchd or systemd starts it when you log in, and",
    "again whenever it ends. It builds the workbench's page, starts the service and waits until it is there.",
    "",
    "Its settings and tokens go in ~/.config/factorify/control-plane.env or worker.env, which only you can read. They are",
    "what you type here and what this shell has set, such as FACTORIFY_WORKER_TOKEN. A file that is there is used as it is.",
    "",
    "  --port <port>      Where the control plane listens. Default: FACTORIFY_PORT or 4310",
    "  --url <url>        The worker's control plane. Default: FACTORIFY_URL, FACTORIFY_CONTROL_PLANE_URL or http://127.0.0.1:4310",
    "  --name <name>      Tells two workers on one machine apart. Default: FACTORIFY_WORKER_NAME",
    "  --queues <queues>  How much of each kind of work it does at once. See factorify worker --help",
  ],
  takes: { words: [1, 1], values: FLAGS.map(({ flag }) => flag), switches: [] },
  run: Effect.fnUntraced(function* (line, context) {
    const { machine, env, print } = context;
    const { checkout } = machine;
    const fs = yield* FileSystem.FileSystem;
    const shellName = line.words[0] === "worker" ? env["FACTORIFY_WORKER_NAME"] : undefined;
    const { role, typed, name } = yield* readLine(line.values.has("name") || !shellName ? line : { ...line, values: new Map([...line.values, ["name", shellName]]) });
    const manager = yield* managerOf(machine, role);
    const id = manager.idOf(role, name);
    const envFile = envFileOf(machine, role, name);

    const info = yield* fs.stat(join(checkout, ".git")).pipe(Effect.option);
    if (Option.isSome(info) && info.value.type === "File") return yield* refuse(`${checkout} is a worktree, which is removed when its work is done. Install from the main checkout.`);
    if (yield* isThere(manager.fileOf(id))) {
      return yield* refuse(`There is a ${id} already: ${manager.fileOf(id)}. pnpm factorify update brings it to the newest version, and ${uninstallCommand(role, name)} removes it.`);
    }
    const kept = yield* fs.stat(envFile).pipe(Effect.option);
    const settings = Option.isSome(kept) ? yield* readSettings(envFile) : yield* gather(role, typed, context);
    const other = FLAGS.find(({ setting }) => typed[setting] !== undefined && typed[setting] !== settings[setting]);
    if (other) return yield* refuse(`${envFile} is there already and is used as it is, but it does not say ${other.setting}=${typed[other.setting]}. Change it there, or leave --${other.flag} out.`);
    const [running] = yield* runningOf([{ id, pid: undefined, code: { role, folder: checkout, settings } }], context);
    if (running) yield* checkPlane(running);

    if (Option.isSome(kept)) {
      print(`Its settings are in ${envFile} already, and stay as they are.`);
      if ((kept.value.mode & 0o077) !== 0) print(`Others on this machine can read them. To stop that: chmod 600 ${envFile}`);
    }
    if (role === "control-plane") {
      print("Building the workbench's page");
      yield* buildPage(machine);
      yield* usePage(machine);
    }
    const path = yield* lastingPath(env["PATH"] ?? "");
    const node = yield* mustRun(machine, "Looking for Node", "sh", ["-c", "command -v node"], { env: { PATH: path } });
    if (Option.isNone(kept)) {
      yield* writeEnvFile(envFile, `# The settings of ${id}, which docs/SETTINGS.md explains. After a change:\n# ${manager.restartCommand(id)}`, settings);
      print(`Wrote its settings to ${envFile}, which only you can read: ${listed(Object.keys(settings))}.`);
    }
    print(`Starting ${id}`);
    yield* bringUp(machine, manager, { id, pid: undefined }, running, codeVersion(checkout), manager.add(id, { role, checkout, envFile, node: node.trim(), path })).pipe(
      Effect.catch((failure) =>
        Effect.flatMap(isThere(manager.fileOf(id)), (stays) =>
          Effect.fail(
            stays
              ? refuse(`${failure.message}\n\nIt stays installed, and is started again whenever it ends. Put its settings right in ${envFile}, or remove it: ${uninstallCommand(role, name)}`)
              : failure,
          ),
        ),
      ),
      Effect.onInterrupt(() =>
        Effect.map(isThere(manager.fileOf(id)), (stays) => {
          if (stays) print(`${id} stays installed, and is started again whenever it ends. To remove it: ${uninstallCommand(role, name)}`);
        }),
      ),
    );

    const lingers = machine.platform !== "linux" || (yield* machine.run("loginctl", ["show-user", String(machine.uid), "--property=Linger", "--value"])).stdout.trim() !== "no";
    return printed(
      [
        `${id} is installed. It starts by itself when you log in, and again whenever it ends.`,
        ...(lingers ? [] : ["It stops when you log out. To keep it running: loginctl enable-linger"]),
        "",
        ...(running ? yield* describeFleet(running.plane) : []),
        "",
        ...table([
          ["Settings", envFile],
          ...(role === "control-plane" ? [["Database", databaseOf(machine, settings)]] : []),
          ["Restart", manager.restartCommand(id)],
          ["Log", manager.logCommand(id)],
          ["Update", "pnpm factorify update"],
          ["Remove", uninstallCommand(role, name)],
        ]),
      ].join("\n"),
    );
  }),
};

/** Lets a worker finish what it holds. When that is given up, or `then` does not work, it takes runs again. */
const afterItsWork = <E, R>(id: string, worker: RunningWorker, context: CommandContext, then: Effect.Effect<void, E, R>) =>
  Effect.uninterruptibleMask((restore) => {
    context.print(`Letting ${worker.workerId} finish what it holds. --now would not wait.`);
    const asked = Effect.mapError(({ message }: CommandFailure) => refuse(`${id} cannot be asked what it holds: ${message} To remove it all the same: --now`));
    return restore(asked(drain(worker))).pipe(
      // It may have been heard, and only its answer lost.
      Effect.onError(() => Effect.ignore(resume(worker))),
      Effect.andThen(restore(Effect.andThen(asked(untilIdle([worker], context)), then)).pipe(Effect.onError(() => giveBack(worker, context.print)))),
    );
  });

export const uninstall: Command = {
  usage: [
    "Usage: factorify uninstall control-plane",
    "       factorify uninstall worker [--name <name>] [--now]",
    "",
    "Stops a service that factorify install made, and removes it. A worker finishes what it holds first.",
    "The settings, the log and the control plane's database stay.",
    "",
    "  --name <name>  The worker that was installed with this name",
    "  --now          Do not wait for what the worker holds: that carries on elsewhere from its last finished step",
  ],
  takes: { words: [1, 1], values: ["name"], switches: ["now"] },
  run: Effect.fnUntraced(function* (line, context) {
    const { machine } = context;
    const fs = yield* FileSystem.FileSystem;
    const { role, name } = yield* readLine(line);
    const manager = yield* managerOf(machine, role);
    const id = manager.idOf(role, name);
    const text = yield* fs.readFileString(manager.fileOf(id)).pipe(Effect.option);
    if (Option.isNone(text)) return yield* refuse(`There is no ${id} here.`);
    const ours = readServiceFile(text.value);
    if (ours === undefined) return yield* refuse(`factorify install did not write ${manager.fileOf(id)}, so it is left alone.`);

    const services = (yield* findServices(machine)).filter((service) => service.id === id && service.pid !== undefined);
    const worker = (yield* runningOf(services, context)).flatMap((running) => (running.role === "worker" ? [running] : []))[0];
    yield* worker === undefined || line.switches.has("now") ? manager.remove(id) : afterItsWork(id, worker, context, manager.remove(id));
    const database = role === "worker" ? "" : `, and its database in ${databaseOf({ ...machine, checkout: ours.checkout }, yield* readSettings(ours.envFile))}`;
    return printed(`Removed ${id}. Its settings stay in ${ours.envFile}${database}.`);
  }),
};
