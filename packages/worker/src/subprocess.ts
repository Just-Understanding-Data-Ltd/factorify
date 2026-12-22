import { type ChildProcess, spawn } from "node:child_process";
import { AGENT_KILL_GRACE_MS, type AgentProcess, spawnUnlessAborted } from "@tx-agent-kit/application/control-plane/worker";
import { Effect } from "effect";

const MAX_STDERR_CHARS = 4000;

export interface ProcessEnd {
  /** Null when the program could not be started. */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  /** The end of what it wrote to stderr, or why it did not start. */
  readonly stderr: string;
}

/**
 * Run a program to its end in its own process group, handing on each piece of its output. A timeout
 * or an abort stops the whole group: SIGTERM first, then SIGKILL if anything still holds on, so a
 * program that ignores SIGTERM (or a child keeping stdout open) cannot keep its job, lease and lane.
 * Null when the attempt was aborted before the program could start.
 */
export const runProcess = (run: {
  readonly process: AgentProcess;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly onStdout: (text: string) => void;
}): Effect.Effect<ProcessEnd | null> =>
  Effect.callback<ProcessEnd | null>((resume) => {
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    // Once only: an abort is also an interruption, and a second SIGTERM would kill what the first one made the
    // program start, such as a script's own clean-up.
    const stopChild = (child: ChildProcess) => {
      if (killTimer !== undefined) return;
      const signalGroup = (sig: NodeJS.Signals) => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, sig);
        } catch {
          child.kill(sig);
        }
      };
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), AGENT_KILL_GRACE_MS);
    };

    // The lease can be lost just before this point: never start the program then.
    const spawned = spawnUnlessAborted(
      run.signal,
      () =>
        spawn(run.process.bin, [...run.process.args], {
          cwd: run.cwd,
          env: run.process.env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        }),
      stopChild,
    );
    if (spawned === undefined) {
      resume(Effect.succeed(null));
      return;
    }
    const child = spawned.process;

    // A child that exits before reading its input raises EPIPE here; its exit status reports the failure.
    child.stdin.on("error", () => undefined);
    if (run.process.stdinText !== undefined) child.stdin.write(run.process.stdinText);
    child.stdin.end();

    const decoder = new TextDecoder();
    child.stdout.on("data", (chunk: Uint8Array) => run.onStdout(decoder.decode(chunk, { stream: true })));

    // Only the tail: a verbose program must not grow worker memory or the completion payload without bound.
    let stderr = "";
    const stderrDecoder = new TextDecoder();
    child.stderr.on("data", (chunk: Uint8Array) => {
      stderr = (stderr + stderrDecoder.decode(chunk, { stream: true })).slice(-MAX_STDERR_CHARS);
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stopChild(child);
    }, run.timeoutMs);
    const end = (exitCode: number | null, message: string) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      spawned.release();
      resume(Effect.succeed({ exitCode, timedOut, stderr: message }));
    };
    child.on("error", (err) => end(null, err.message));
    child.on("close", (code) => end(code ?? 1, stderr));

    // Whoever interrupted this may let go of the job next, so wait until the program has gone.
    return Effect.callback<void>((stopped) => {
      clearTimeout(timer);
      stopChild(child);
      const giveUp = setTimeout(() => stopped(Effect.void), AGENT_KILL_GRACE_MS + 1_000);
      child.on("close", () => {
        clearTimeout(giveUp);
        stopped(Effect.void);
      });
    });
  });
