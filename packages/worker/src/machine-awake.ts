/** Keeps the machine from falling asleep by itself while its worker holds a run, where the system has a program for that. */
import { type ChildProcess, spawn } from "node:child_process";

/** The program, which ends with this process as well: a worker that is killed must not keep its machine awake. */
const programFor = (platform: NodeJS.Platform): readonly [bin: string, ...args: ReadonlyArray<string>] | undefined => {
  if (platform === "darwin") return ["caffeinate", "-i", "-w", `${process.pid}`];
  if (platform === "linux") return ["systemd-inhibit", "--what=idle", "--who=Factorify", "--why=A worker holds a run", "tail", `--pid=${process.pid}`, "-f", "/dev/null"];
  return undefined;
};

export const makeMachineAwake = (platform: NodeJS.Platform = process.platform) => {
  let runs = 0;
  let running: ChildProcess | undefined;

  const start = () => {
    const [bin, ...args] = programFor(platform) ?? [];
    if (bin === undefined) return;
    try {
      // In a process group of its own, so that what it starts is stopped with it.
      const child = spawn(bin, args, { stdio: "ignore", detached: true });
      running = child;
      child.once("exit", () => {
        // Its id may be another program's by the time the last run ends.
        if (running === child) running = undefined;
      });
      child.once("error", () => undefined);
      child.unref();
    } catch {
      // The machine may sleep then, as it may without the program.
    }
  };
  const stop = () => {
    try {
      if (running?.pid !== undefined) process.kill(-running.pid, "SIGTERM");
    } catch {
      // It has just ended.
    }
    running = undefined;
  };

  return {
    /** The worker has one more run. */
    hold: () => {
      runs += 1;
      if (runs === 1) start();
    },
    /** It has one less. */
    letGo: () => {
      runs -= 1;
      if (runs === 0) stop();
    },
  };
};
