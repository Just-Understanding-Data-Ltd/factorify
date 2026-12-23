/** Ends a program when whoever started it is gone. It imports nothing of ours, since plain Node loads it for `pnpm dev`. */
import { type ChildProcess, spawn } from "node:child_process";

/** Whether a process is there, or with a negative number anything of a process group. */
export const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    // Whatever may not be asked is there.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * Waits until its input closes, however the process at the other end is ended. Then it ends the group $1, with force after $2 tries.
 * It names each signal with -s: the /bin/sh of Debian and Ubuntu refuses `kill -TERM -- -123`, and would end nothing.
 */
const GUARD = `read -r _
kill -s TERM -- "-$1"
tries=0
while [ $tries -lt "$2" ]; do
  sleep 0.2
  kill -s 0 -- "-$1" || exit 0
  tries=$((tries + 1))
done
kill -s KILL -- "-$1"`;

/**
 * Starts a guard for the process group of `child`, which has `patience` milliseconds to end once it is asked to.
 * Closing the guard's input sets it off. Kill the guard when the group has ended by itself: the system may give
 * its number to another program.
 */
export const startGuard = (child: ChildProcess, patience: number) =>
  spawn("/bin/sh", ["-c", GUARD, "sh", String(child.pid), String(Math.ceil(patience / 200))], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
