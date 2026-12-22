/**
 * Runs several servers as one: all of them end when one ends, when this process does, or when the pnpm that
 * started it is gone. A pnpm that is stopped by its process id doesn't pass that on to what it started, and
 * whoever stopped it believes that the servers have ended.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { basename } from "node:path";
import { ancestry, listProcesses } from "./servers.ts";

export interface Command {
  readonly name: string;
  readonly run: readonly [program: string, ...args: ReadonlyArray<string>];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** Waits until its input closes, however the process at the other end is ended. Then it ends the group $1, with force after $2 tries. */
const GUARD = `read -r _
kill -TERM -- "-$1"
tries=0
while [ $tries -lt "$2" ]; do
  sleep 0.2
  kill -0 -- "-$1" || exit 0
  tries=$((tries + 1))
done
kill -KILL -- "-$1"`;

const runsPnpm = (command: string): boolean => command.split(/\s+/, 2).some((word) => /^pnpm(\.[cm]?js)?$/.test(basename(word)));

export const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const ended = (child: ChildProcess): Promise<number | null> =>
  new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", (error) => {
      console.error(error.message);
      resolve(1);
    });
  });

/**
 * Runs them until they have all ended, which they have `patience` milliseconds for once they are asked to. Answers
 * the name of the one that ended by itself, or undefined when they were stopped.
 */
export const runTogether = async (commands: ReadonlyArray<Command>, patience = 8_000): Promise<string | undefined> => {
  // It may be several processes: a wrapper, and the version of pnpm that the wrapper chose.
  const pnpm = ancestry(listProcesses()).slice(1).filter(({ command }) => runsPnpm(command));
  let failed: string | undefined;
  let stopping = false;
  const running = commands.map(({ name, run: [program, ...args], cwd, env }) => {
    // A group of its own, so that what it starts can be ended with it.
    const child = spawn(program, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "inherit", "inherit"] });
    const guard = spawn("/bin/sh", ["-c", GUARD, "sh", String(child.pid), String(patience / 200)], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    return { guard, done: Promise.all([ended(child).then(() => stop(name)), ended(guard)]) };
  });
  const stop = (name?: string): void => {
    if (!stopping) failed = name;
    stopping = true;
    for (const { guard } of running) guard.stdin.end();
  };
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.once(signal, () => stop());
  const watch = setInterval(() => {
    if (!pnpm.every(({ pid }) => isAlive(pid))) stop();
  }, 1_000);
  await Promise.all(running.map(({ done }) => done));
  clearInterval(watch);
  return failed;
};
