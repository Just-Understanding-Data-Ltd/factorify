/**
 * What a service really runs. Its file may name only a script of its owner's, so the processes that it
 * started are asked: which of them is Factorify, from which checkout, and with which settings.
 */
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { Effect } from "effect";
import { readText } from "./files";
import type { Machine } from "./machine";

export type Role = "control-plane" | "worker";

export type Settings = Readonly<Record<string, string | undefined>>;

/** Factorify, as one process runs it. */
export interface Code {
  readonly role: Role;
  /** The checkout that it runs from. */
  readonly folder: string;
  readonly settings: Settings;
}

interface Process {
  readonly pid: number;
  readonly parent: number;
  readonly command: string;
}

const SCRIPTS: Readonly<Record<Role, RegExp>> = {
  "control-plane": /(\S*)apps\/control-plane\/src\/index\.ts(?= |$)/,
  worker: /(\S*)apps\/cli\/src\/factorify-cli\.ts worker start(?= |$)/,
};

const roleOf = ({ command }: Process): Role | undefined => {
  if (SCRIPTS["control-plane"].test(command)) return "control-plane";
  return SCRIPTS.worker.test(command) ? "worker" : undefined;
};

const listProcesses = (machine: Machine) =>
  machine.run("ps", ["-Aww", "-o", "pid=", "-o", "ppid=", "-o", "command="]).pipe(
    Effect.map(({ stdout }) =>
      stdout.split("\n").flatMap((line): ReadonlyArray<Process> => {
        const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
        return command === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), command }];
      }),
    ),
  );

/** The program below this process that is Factorify's: not the shell and the tools that only started it, nor what it started itself. */
const programBelow = (all: ReadonlyArray<Process>, pid: number): Process | undefined => {
  const family = all.filter((process) => process.pid === pid);
  for (const { pid: parent } of family) family.push(...all.filter((process) => process.parent === parent && !family.includes(process)));
  const started = (above: Process): Process => {
    const below = all.find((process) => process.parent === above.pid && roleOf(process) === roleOf(above));
    return below === undefined ? above : started(below);
  };
  const first = family.find((process) => roleOf(process) !== undefined);
  return first && started(first);
};

/** `NAME=value` pairs, as the operating system keeps them for a process. */
const environmentOf = Effect.fnUntraced(function* (machine: Machine, { pid, command }: Process) {
  if (machine.platform !== "darwin") return (yield* machine.run("cat", [`/proc/${pid}/environ`])).stdout.split("\0");
  // It follows the command there, with only a space between two of them.
  const { stdout } = yield* machine.run("ps", ["-Eww", "-o", "command=", "-p", String(pid)]);
  return stdout.slice(command.length).split(/\s(?=[A-Za-z_]\w*=)/);
});

const folderOf = Effect.fnUntraced(function* (machine: Machine, { pid }: Process) {
  if (machine.platform !== "darwin") return (yield* machine.run("readlink", [`/proc/${pid}/cwd`])).stdout.trim();
  const { stdout } = yield* machine.run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
  return /^n(.+)$/m.exec(stdout)?.[1] ?? "";
});

/** What stands behind an option on a command line, which has lost its quotes by now. */
const optionOf = (command: string, name: string): string | undefined => new RegExp(` --${name}[= ](.+?)(?= --|$)`).exec(command)?.[1];

export const VERTICALS_DIR = "FACTORIFY_VERTICALS_DIR";

/** Options of `worker start` that stand for a setting. */
const OPTIONS = [["url", "FACTORIFY_URL"], ["name", "FACTORIFY_WORKER_NAME"], ["token", "FACTORIFY_WORKER_TOKEN"], ["verticals", VERTICALS_DIR]] as const;

/** Where a program that runs from this checkout with these settings takes its verticals from. */
export const verticalsOf = (checkout: string, settings: Settings): string => resolve(checkout, settings[VERTICALS_DIR] || "verticals");

/** The settings in an env file; none when it cannot be read. */
export const readSettings = (path: string) => Effect.map(readText(path), (text): Settings => parseEnv(text));

/** What the process with this id runs, or something below it. Undefined when none of that is Factorify's. */
export const codeOf = Effect.fnUntraced(function* (machine: Machine, pid: number) {
  const process = programBelow(yield* listProcesses(machine), pid);
  const role = process && roleOf(process);
  if (process === undefined || role === undefined) return undefined;
  const { command } = process;
  const environment = (yield* environmentOf(machine, process)).flatMap((pair) => {
    const at = pair.indexOf("=");
    return at > 0 ? [[pair.slice(0, at), pair.slice(at + 1)] as const] : [];
  });
  const cwd = yield* folderOf(machine, process);
  const envFile = optionOf(command, "env-file");
  const typed = OPTIONS.flatMap(([option, name]) => {
    const value = optionOf(command, option);
    return value === undefined ? [] : [[name, value] as const];
  });
  const settings: Settings = { ...(envFile === undefined ? {} : yield* readSettings(resolve(cwd, envFile))), ...Object.fromEntries(environment), ...Object.fromEntries(typed) };
  const verticals = settings[VERTICALS_DIR];
  return {
    role,
    folder: command.includes(join(machine.checkout, "apps/")) ? machine.checkout : resolve(cwd, SCRIPTS[role].exec(command)?.[1] ?? ""),
    // It may have been started elsewhere than in its checkout.
    settings: verticals ? { ...settings, [VERTICALS_DIR]: resolve(cwd, verticals) } : settings,
  } satisfies Code;
});
