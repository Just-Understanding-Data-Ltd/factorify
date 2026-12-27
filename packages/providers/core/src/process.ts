import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:os";
import { Effect } from "effect";
import type { AgentProcess } from "./contract";
import { startGuard } from "./guard";
import { HangLimit, watchForHang } from "./hang-watch";
import { AGENT_KILL_GRACE_MS } from "./stop";

const MAX_STDERR_CHARS = 4000;
/** For the last output of a program that has exited to arrive, before what it left behind is stopped. */
const LAST_OUTPUT_MS = 1_000;
const LOOK_EVERY_MS = 20;

export interface ProcessEnd {
  /** As `exitCodeOf` gives it, or null when the program could not be started. */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  /** Set when it was stopped because it had hung: how many milliseconds it had done nothing. */
  readonly hungAfterMs?: number | undefined;
  /** The end of what it wrote to stderr, or why it did not start. */
  readonly stderr: string;
}

/** The input of a program that is talked to while it runs. */
export interface ProcessInput {
  readonly write: (text: string) => void;
  /** Close its input, which tells it that nothing more will come. It is stopped if it stays. */
  readonly end: () => void;
}

/** A program's exit code; for one that a signal ended 128 and the signal, as in a shell. */
export const exitCodeOf = (code: number | null, signal: NodeJS.Signals | null): number => code ?? (signal === null ? 1 : 128 + constants.signals[signal]);

/** Sends a signal to a program that has a process group of its own, and to all that is left of what it started. */
export const signalGroup = (child: ChildProcess, signal: NodeJS.Signals): void => {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
};

/** Whether anything that this process may signal is left of a program and of what it started. */
const isGroupAlive = ({ pid }: ChildProcess): boolean => {
  try {
    return pid !== undefined && process.kill(-pid, 0);
  } catch {
    return false;
  }
};

/**
 * Run a program to its end in its own process group, handing on each piece of its output. A timeout
 * or an abort stops the whole group: SIGTERM first, then SIGKILL if anything still holds on, so a
 * program that ignores SIGTERM (or a child keeping stdout open) cannot keep its job, lease and slot.
 * So is one that has hung, as `HangLimit` says.
 * A guard beside the program does the same when this process is gone, however it ended.
 * Null when the attempt was aborted before the program could start.
 */
export const runProcess = (run: {
  readonly process: AgentProcess;
  readonly cwd: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onStdout: (text: string) => void;
  readonly onStderr?: ((text: string) => void) | undefined;
  /** Keeps the program's input open and hands it over. Without this, it is closed after `stdinText`. */
  readonly onStart?: ((input: ProcessInput) => void) | undefined;
}): Effect.Effect<ProcessEnd | null> => Effect.flatMap(HangLimit, (limit) => runWithin(limit, run));

const runWithin = (hangLimit: HangLimit, run: Parameters<typeof runProcess>[0]): Effect.Effect<ProcessEnd | null> =>
  Effect.callback<ProcessEnd | null>((resume) => {
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let isKilled = false;
    // Once only: an abort is also an interruption, and a second SIGTERM would kill what the first one made the
    // program start, such as a script's own clean-up.
    const stopChild = (child: ChildProcess) => {
      if (killTimer !== undefined) return;
      signalGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        isKilled = true;
        killGroup(child);
        // What has left the group is out of reach, and may hold the output for as long as it runs.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, AGENT_KILL_GRACE_MS);
    };
    const killGroup = (child: ChildProcess) => {
      signalGroup(child, "SIGKILL");
      // The group's number may be another program's soon, which the guard must not end.
      guard.kill("SIGKILL");
    };

    const start = () => {
      try {
        return spawn(run.process.bin, [...run.process.args], { cwd: run.cwd, env: run.process.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
      } catch (err) {
        // spawn throws at once for a path or variable that no program can have.
        return err instanceof Error ? err.message : String(err);
      }
    };
    // The lease can be lost just before this point: never start the program then. This check, the start and
    // the listener are one synchronous step, so an abort either comes before the start or reaches the program.
    if (run.signal?.aborted) {
      resume(Effect.succeed(null));
      return;
    }
    const child = start();
    if (typeof child === "string") {
      resume(Effect.succeed({ exitCode: null, timedOut: false, stderr: child }));
      return;
    }
    if (child.pid === undefined) {
      // It says why a moment later. When no more files may be opened, it has no streams either.
      child.once("error", ({ message }) => resume(Effect.succeed({ exitCode: null, timedOut: false, stderr: message })));
      return;
    }
    const guard = startGuard(child, AGENT_KILL_GRACE_MS);
    // Without its guard the program works as well.
    guard.on("error", () => undefined);
    const onAbort = () => stopChild(child);
    run.signal?.addEventListener("abort", onAbort, { once: true });

    // A child that exits before reading its input raises EPIPE here; its exit status reports the failure.
    child.stdin.on("error", () => undefined);
    let leaving: ReturnType<typeof setTimeout> | undefined;
    if (run.process.stdinText !== undefined) child.stdin.write(run.process.stdinText);
    if (run.onStart === undefined) child.stdin.end();
    else {
      run.onStart({
        write: (text) => {
          if (child.stdin.writable) child.stdin.write(text);
        },
        end: () => {
          child.stdin.end();
          leaving ??= setTimeout(() => stopChild(child), AGENT_KILL_GRACE_MS);
        },
      });
    }

    let hungAfterMs: number | undefined;
    const watch = watchForHang(child.pid, hangLimit, () => {
      hungAfterMs = hangLimit.afterMs;
      stopChild(child);
    });

    const decoder = new TextDecoder();
    for (const output of [child.stdout, child.stderr]) output.on("data", watch.heard);
    child.stdout.on("data", (chunk: Uint8Array) => run.onStdout(decoder.decode(chunk, { stream: true })));

    // Only the tail: a verbose program must not grow worker memory or the completion payload without bound.
    let stderr = "";
    const stderrDecoder = new TextDecoder();
    child.stderr.on("data", (chunk: Uint8Array) => {
      const text = stderrDecoder.decode(chunk, { stream: true });
      run.onStderr?.(text);
      stderr = (stderr + text).slice(-MAX_STDERR_CHARS);
    });

    let timedOut = false;
    const timer =
      run.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            stopChild(child);
          }, run.timeoutMs);
    let leftBehind: ReturnType<typeof setTimeout> | undefined;
    let onEnd: (() => void) | undefined;
    const end = (exitCode: number) => {
      clearTimeout(leftBehind);
      clearTimeout(leaving);
      // Something it started may have outlived it, by ignoring SIGTERM or because the program just left it there.
      killGroup(child);
      clearTimeout(killTimer);
      run.signal?.removeEventListener("abort", onAbort);
      resume(Effect.succeed({ exitCode, timedOut, ...(hungAfterMs === undefined ? {} : { hungAfterMs }), stderr }));
      onEnd?.();
    };
    // A signal was refused, since the program is not ours to stop, such as one of sudo. It is waited for.
    child.on("error", () => undefined);
    child.on("exit", () => {
      clearTimeout(timer);
      watch.stop();
      leftBehind = setTimeout(() => stopChild(child), LAST_OUTPUT_MS);
    });
    // "close" waits for everyone who holds the program's output open.
    child.on("close", (code, signal) => {
      const settle = () => {
        // What it started was told to end with it, and has as long for that, also when it holds no output.
        if (killTimer !== undefined && !isKilled && isGroupAlive(child)) setTimeout(settle, LOOK_EVERY_MS);
        else end(exitCodeOf(code, signal));
      };
      settle();
    });

    // Whoever interrupted this may let go of the job next, so wait until the program has gone.
    return Effect.callback<void>((stopped) => {
      clearTimeout(timer);
      watch.stop();
      stopChild(child);
      const giveUp = setTimeout(() => stopped(Effect.void), AGENT_KILL_GRACE_MS + 1_000);
      onEnd = () => {
        clearTimeout(giveUp);
        stopped(Effect.void);
      };
    });
  });

/** Enough for any status or list of models; what follows is dropped. */
const MAX_QUICK_CHARS = 1 << 20;

export interface QuickAnswer {
  readonly code: number;
  readonly stdout: string;
  /** The end of what it wrote there, or why it did not start. */
  readonly stderr: string;
}

/**
 * Run a program briefly, answering its exit code and what it printed. One that cannot run, or takes too
 * long, answers 1. It is stopped with whoever asked, so a program that hangs never outlives the worker.
 */
export const quickCommand = (
  bin: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  timeoutMs = 6_000,
): Effect.Effect<QuickAnswer> =>
  Effect.suspend(() => {
    let stdout = "";
    return runProcess({
      process: { bin, args, env },
      cwd: process.cwd(),
      timeoutMs,
      onStdout: (text) => {
        stdout = (stdout + text).slice(0, MAX_QUICK_CHARS);
      },
    }).pipe(Effect.map((end) => ({ code: end === null || end.timedOut ? 1 : (end.exitCode ?? 1), stdout, stderr: end?.stderr ?? "" })));
  });
