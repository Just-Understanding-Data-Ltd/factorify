/** Factorify as services of this user: launchd's agents on a Mac, systemd's units on Linux. */
import { dirname, join } from "node:path";
import type { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Option, Result, Schedule } from "effect";
import { type CommandFailure, refuse } from "../commands/command";
import { answerOf, type Machine, mustRun } from "./machine";
import { type Code, codeOf, readSettings, type Role } from "./processes";
import { type InstalledService, launchdFile, readServiceFile, systemdFile } from "./service-files";

type Asking<A> = Effect.Effect<A, CommandFailure, NodeServices.NodeServices>;

export interface Service {
  /** What launchd or systemd calls it: `com.factorify.worker`, `factorify-worker.service`. */
  readonly id: string;
  /** Its process, while it runs. */
  readonly pid: number | undefined;
}

export interface ServiceManager {
  readonly idOf: (role: Role, name?: string) => string;
  readonly fileOf: (id: string) => string;
  /** Every service that is called Factorify's, whoever wrote its file. */
  readonly list: Asking<ReadonlyArray<Service>>;
  readonly restart: (id: string) => Asking<void>;
  /** What somebody types to do that. */
  readonly restartCommand: (id: string) => string;
  /** Writes a service's file, starts the service, and keeps it running. Of one that is refused nothing stays. */
  readonly add: (id: string, service: InstalledService) => Asking<void>;
  /** Stops a service for good, and removes its file. */
  readonly remove: (id: string) => Asking<void>;
  /** The end of what it printed. */
  readonly lastLines: (id: string) => Asking<string>;
  /** What somebody types to follow what a service of ours prints. */
  readonly logCommand: (id: string) => string;
}

/** How much of a log is shown. */
const LINES = 15;

const indented = (text: string): string => text.trimEnd().split("\n").slice(-LINES).map((line) => `  ${line}`).join("\n");

const makeFolder = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.mapError(fs.makeDirectory(path, { recursive: true }), ({ message }) => refuse(message));
});

const writeFile = Effect.fnUntraced(function* (path: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* makeFolder(dirname(path));
  yield* Effect.mapError(fs.writeFileString(path, text), ({ message }) => refuse(message));
});

const removeFile = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.mapError(fs.remove(path, { force: true }), ({ message }) => refuse(message));
});

const launchd = (machine: Machine): ServiceManager => {
  const PREFIX = "com.factorify.";
  const folder = join(machine.home, "Library/LaunchAgents");
  const domain = `gui/${machine.uid}`;
  const launchctl = (what: string, ...args: ReadonlyArray<string>) => mustRun(machine, what, "launchctl", args);
  const about = (id: string) => machine.run("launchctl", ["print", `${domain}/${id}`]);
  const fileOf = (id: string) => join(folder, `${id}.plist`);
  const logOf = (id: string) => join(machine.home, ".local/state/factorify/logs", `${id}.log`);
  /** Fails while launchd still has it. */
  const isGone = (id: string) =>
    Effect.flatMap(about(id), ({ exitCode }) => (exitCode === 0 ? Effect.fail(refuse(`${id} was asked to stop, and still runs.`)) : Effect.void));
  return {
    idOf: (role, name) => `${PREFIX}${role}${name === undefined ? "" : `-${name}`}`,
    fileOf,
    list: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const files = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed((): Array<string> => []));
      const ids = files.filter((file) => file.startsWith(PREFIX) && file.endsWith(".plist")).map((file) => file.slice(0, -".plist".length));
      return yield* Effect.forEach(ids.sort(), (id) =>
        about(id).pipe(Effect.map(({ stdout }): Service => ({ id, pid: Number(/^\s*pid = (\d+)$/m.exec(stdout)?.[1]) || undefined }))),
      );
    }),
    restart: (id) => Effect.asVoid(launchctl(`Restarting ${id}`, "kickstart", "-k", `${domain}/${id}`)),
    restartCommand: (id) => `launchctl kickstart -k ${domain}/${id}`,
    add: Effect.fnUntraced(function* (id: string, service: InstalledService) {
      yield* makeFolder(dirname(logOf(id)));
      yield* writeFile(fileOf(id), launchdFile(id, service, logOf(id)));
      yield* launchctl(`Starting ${id}`, "bootstrap", domain, fileOf(id)).pipe(Effect.tapError(() => Effect.ignore(removeFile(fileOf(id)))));
    }),
    remove: Effect.fnUntraced(function* (id: string) {
      if (Result.isFailure(yield* Effect.result(isGone(id)))) {
        const ran = yield* machine.run("launchctl", ["bootout", `${domain}/${id}`]);
        // 36: it has been asked to stop, and takes a moment.
        if (ran.exitCode !== 36) yield* answerOf(`Stopping ${id}`, ran);
        yield* Effect.retry(isGone(id), Schedule.spaced("200 millis").pipe(Schedule.upTo({ duration: "30 seconds" })));
      }
      yield* removeFile(fileOf(id));
    }),
    lastLines: Effect.fnUntraced(function* (id: string) {
      const fs = yield* FileSystem.FileSystem;
      const { stdout } = yield* about(id);
      const logs = new Set([...stdout.matchAll(/^\s*std(?:out|err) path = (.+)$/gm)].flatMap(([, path]) => path ?? []));
      const texts = yield* Effect.forEach(logs, (path) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => "")));
      return texts.filter((text) => text !== "").map(indented).join("\n");
    }),
    logCommand: (id) => `tail -f ${logOf(id)}`,
  };
};

const systemd = (machine: Machine): ServiceManager => {
  const systemctl = (what: string, ...args: ReadonlyArray<string>) => mustRun(machine, what, "systemctl", ["--user", ...args]);
  const fileOf = (id: string) => join(machine.home, ".config/systemd/user", id);
  const readFiles = systemctl("Having systemd read its files", "daemon-reload");
  const forget = (id: string) => Effect.asVoid(Effect.andThen(removeFile(fileOf(id)), readFiles));
  return {
    idOf: (role, name) => `factorify-${role}${name === undefined ? "" : `-${name}`}.service`,
    fileOf,
    list: Effect.gen(function* () {
      const ran = yield* machine.run("systemctl", ["--user", "show", "--property=Id,MainPID", "factorify*.service"]);
      if (ran.exitCode === 127) return [];
      const text = yield* answerOf("Asking systemd for its services", ran);
      const services = text.split("\n\n").flatMap((block): ReadonlyArray<Service> => {
        const id = /^Id=(.+)$/m.exec(block)?.[1];
        return id === undefined ? [] : [{ id, pid: Number(/^MainPID=(\d+)$/m.exec(block)?.[1]) || undefined }];
      });
      return services.sort((a, b) => a.id.localeCompare(b.id));
    }),
    restart: (id) => Effect.asVoid(systemctl(`Restarting ${id}`, "restart", id)),
    restartCommand: (id) => `systemctl --user restart ${id}`,
    add: Effect.fnUntraced(function* (id: string, service: InstalledService) {
      yield* writeFile(fileOf(id), systemdFile(service));
      yield* readFiles.pipe(
        Effect.andThen(systemctl(`Starting ${id}`, "enable", "--now", id)),
        Effect.tapError(() => machine.run("systemctl", ["--user", "disable", "--now", id]).pipe(Effect.andThen(forget(id)), Effect.ignore)),
      );
    }),
    remove: (id) => Effect.andThen(systemctl(`Stopping ${id}`, "disable", "--now", id), forget(id)),
    lastLines: (id) =>
      machine
        .run("journalctl", ["--user", "--unit", id, "--lines", String(LINES), "--no-pager", "--output", "cat"])
        .pipe(Effect.map(({ stdout }) => (stdout === "" ? "" : indented(stdout)))),
    logCommand: (id) => `journalctl --user --follow --unit ${id}`,
  };
};

/** Undefined on a system that has neither. */
export const serviceManager = (machine: Machine): ServiceManager | undefined =>
  machine.platform === "darwin" ? launchd(machine) : machine.platform === "linux" ? systemd(machine) : undefined;

export interface KnownService extends Service {
  /** What it runs. Undefined when that is nothing of ours, or cannot be told because it does not run. */
  readonly code: Code | undefined;
  /** Whether `factorify install` wrote its file. */
  readonly isOurs: boolean;
}

/** Every service that is called Factorify's, and what each runs. */
export const findServices = Effect.fnUntraced(function* (machine: Machine) {
  const manager = serviceManager(machine);
  if (manager === undefined) return [];
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.forEach(
    yield* manager.list,
    Effect.fnUntraced(function* (service) {
      const file = yield* fs.readFileString(manager.fileOf(service.id)).pipe(Effect.option);
      const ours = Option.isSome(file) ? readServiceFile(file.value) : undefined;
      if (ours) {
        const settings = yield* readSettings(ours.envFile);
        return { ...service, code: { role: ours.role, folder: ours.checkout, settings }, isOurs: true } satisfies KnownService;
      }
      const code = service.pid === undefined ? undefined : yield* codeOf(machine, service.pid);
      return { ...service, code, isOurs: false } satisfies KnownService;
    }),
  );
});
