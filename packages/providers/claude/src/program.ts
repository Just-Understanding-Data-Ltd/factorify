/** Claude Code's program, spoken to by its vendor's SDK. Starting and stopping it stays with `runProcess`. */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Options, Query, SDKUserMessage, SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { lineReader, type TurnFailure, turnFailure } from "@tx-agent-kit/provider-core";
import { type ProcessEnd, type ProcessInput, runProcess } from "@tx-agent-kit/provider-core/node";
import { Effect, Fiber, type Scope } from "effect";

/** The program as the SDK sees it. It passes on what the real one prints, and what that one is told. */
class SeenProgram extends EventEmitter implements SpawnedProcess {
  readonly stdin = new PassThrough({ encoding: "utf8" });
  readonly stdout = new PassThrough();
  readonly stop = new AbortController();
  exitCode: number | null = null;
  /** What the SDK wants started. */
  wanted: SpawnOptions | undefined;

  // The SDK gives up on its session over a line like `null`, which no message of the program's is.
  private readonly lines = lineReader((line) => {
    if (line.trimStart().startsWith("{")) this.stdout.write(`${line}\n`);
  });
  readonly receive = this.lines.push;

  get killed(): boolean {
    return this.stop.signal.aborted;
  }

  kill(): boolean {
    this.stop.abort();
    return true;
  }

  open({ write, end }: ProcessInput): void {
    this.stdin.on("data", (chunk: string) => write(chunk));
    this.stdin.on("end", end);
  }

  end(exitCode: number): void {
    this.lines.end();
    this.exitCode = exitCode;
    this.stdout.end();
    this.emit("exit", exitCode, null);
  }
}

export interface Session {
  readonly query: Query;
  readonly hasEnded: () => boolean;
  /** Waits for the program to end by itself. */
  readonly end: Effect.Effect<ProcessEnd | null>;
}

/** Why the SDK could not go on, though its program did not say so. */
export const sdkFailure = <E>(cause: E): TurnFailure =>
  turnFailure("failed", `Claude Code's SDK failed: ${cause instanceof Error ? cause.message : String(cause)}`);

/** Start the program with a session of the SDK's. Both are over, with all the program started, when the scope is. */
export const openSession = (
  prompt: string | AsyncIterable<SDKUserMessage>,
  options: Options & { readonly cwd: string },
): Effect.Effect<Session, TurnFailure, Scope.Scope> =>
  Effect.gen(function* () {
    // Only now: it takes tens of megabytes, and most commands run no agent.
    const sdk = yield* Effect.tryPromise({ try: () => import("@anthropic-ai/claude-agent-sdk"), catch: sdkFailure });
    const program = new SeenProgram();
    const spawnClaudeCodeProcess = (wanted: SpawnOptions) => {
      program.wanted = wanted;
      return program;
    };
    const query = yield* Effect.acquireRelease(
      Effect.try({ try: () => sdk.query({ prompt, options: { ...options, spawnClaudeCodeProcess } }), catch: sdkFailure }),
      (opened) => Effect.sync(() => opened.close()),
    );
    if (program.wanted === undefined) return yield* turnFailure("failed", "Claude Code's SDK started no program");
    const { command: bin, args, env } = program.wanted;
    const running = yield* runProcess({
      process: { bin, args, env: Object.fromEntries(Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]]))) },
      cwd: options.cwd,
      signal: program.stop.signal,
      onStart: (input) => program.open(input),
      onStdout: program.receive,
    }).pipe(
      Effect.tap((end) => Effect.sync(() => program.end(end?.exitCode ?? 1))),
      Effect.onInterrupt(() => Effect.sync(() => program.end(1))),
      Effect.forkScoped,
    );
    return { query, hasEnded: () => program.exitCode !== null, end: Fiber.join(running) };
  });
