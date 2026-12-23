/** JSON-RPC over a program's standard input and output, one message a line. */
import { Data, type Duration, Effect, Fiber, Option, Schema } from "effect";
import { crashOf } from "./cli";
import type { AgentProcess, TurnFailure } from "./contract";
import { turnFailure } from "./failure";
import { type ProcessInput, runProcess } from "./process";
import { lenient } from "./stream-line";
import { lineReader, type TurnLog } from "./turn-log";

const METHOD_NOT_FOUND = -32601;

const RpcId = Schema.Union([Schema.String, Schema.Number]);
const RpcError = Schema.Struct({ code: lenient(Schema.Number), message: lenient(Schema.String), data: Schema.optionalKey(Schema.Json) });

const decodeMessage = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: lenient(RpcId),
      method: lenient(Schema.String),
      params: Schema.optionalKey(Schema.Json),
      result: Schema.optionalKey(Schema.Json),
      error: lenient(RpcError),
    }),
  ),
);

/** The agent answered a request with an error. */
export class AgentRefusal extends Data.TaggedError("AgentRefusal")<{
  readonly method: string;
  readonly message: string;
  readonly code?: number | undefined;
  readonly data?: Schema.Json | undefined;
}> {}

type Answer = Effect.Effect<Schema.Json, AgentRefusal | TurnFailure>;

type AnyMethods = Readonly<Record<string, object | undefined>>;

/** A connection for a protocol, given what each of its requests and notifications is sent with. */
export interface RpcConnection<Requests = AnyMethods, Notices = AnyMethods> {
  /** What an agent answers is whatever it sent: its types are only a promise, so each answer is still to be read. */
  readonly request: <M extends keyof Requests & string>(method: M, params: Requests[M]) => Answer;
  readonly notify: <M extends keyof Notices & string>(method: M, params: Notices[M]) => void;
  /** Hand over the program's input. What was sent before goes out first. */
  readonly open: (input: ProcessInput) => void;
  readonly receive: (text: string) => void;
  /** Close the program's input. */
  readonly end: () => void;
  /** The program has gone: everything still waiting for it, and all that comes later, fails with this. */
  readonly lost: (failure: TurnFailure) => void;
}

export interface RpcListener {
  readonly onNotice?: ((method: string, params: Schema.Json | undefined) => void) | undefined;
  /** The answer to a request of the agent's. With none, the agent is told that the method is not supported. */
  readonly onRequest?: ((method: string, params: Schema.Json | undefined) => object | undefined) | undefined;
  readonly onLost?: ((failure: TurnFailure) => void) | undefined;
}

/** `envelope` is what the protocol puts in every message, such as its JSON-RPC version. */
export const makeRpcConnection = (listener: RpcListener, envelope: { readonly jsonrpc?: "2.0" } = {}): RpcConnection => {
  const waiting = new Map<typeof RpcId.Type, { readonly method: string; readonly resume: (answer: Answer) => void }>();
  const unsent: Array<string> = [];
  let input: ProcessInput | undefined;
  let gone: TurnFailure | undefined;
  let lastId = 0;

  const send = (message: object) => {
    const line = `${JSON.stringify({ ...envelope, ...message })}\n`;
    if (input === undefined) unsent.push(line);
    else input.write(line);
  };

  const readLine = (line: string) => {
    // Some agents also print log lines here. A line that is no message is not for us.
    const message = Option.getOrUndefined(decodeMessage(line));
    if (message === undefined) return;
    const { id, method, params, result, error } = message;
    if (method !== undefined) {
      if (id === undefined) return listener.onNotice?.(method, params);
      const answer = listener.onRequest?.(method, params);
      return send(answer === undefined ? { id, error: { code: METHOD_NOT_FOUND, message: `${method} is not supported` } } : { id, result: answer });
    }
    const asked = id === undefined ? undefined : waiting.get(id);
    if (id === undefined || asked === undefined) return;
    waiting.delete(id);
    asked.resume(
      error ? Effect.fail(new AgentRefusal({ ...error, method: asked.method, message: error.message || "no reason was given" })) : Effect.succeed(result ?? null),
    );
  };
  const lines = lineReader(readLine);

  return {
    request: (method, params) =>
      Effect.callback((resume) => {
        if (gone) {
          resume(Effect.fail(gone));
          return undefined;
        }
        lastId += 1;
        const id = lastId;
        waiting.set(id, { method, resume });
        send({ id, method, params });
        return Effect.sync(() => waiting.delete(id));
      }),
    notify: (method, params) => send({ method, params }),
    open: (opened) => {
      input = opened;
      for (const line of unsent.splice(0)) opened.write(line);
    },
    receive: lines.push,
    end: () => input?.end(),
    lost: (failure) => {
      lines.end();
      gone = failure;
      for (const { resume } of waiting.values()) resume(Effect.fail(failure));
      waiting.clear();
      listener.onLost?.(failure);
    },
  };
};

/** For an agent to stop by itself, and save its conversation, before its program is ended. */
export const GOODBYE = "2 seconds";

/** Run a program and use the connection to it. It is ended with `use`. */
export const withConnection = <A>(
  { displayName, process, cwd, log, link }: {
    readonly displayName: string;
    readonly process: AgentProcess;
    readonly cwd: string;
    readonly log: TurnLog;
    readonly link: Pick<RpcConnection, "open" | "receive" | "end" | "lost">;
  },
  use: Effect.Effect<A, TurnFailure>,
): Effect.Effect<A, TurnFailure> =>
  Effect.acquireUseRelease(
    Effect.forkChild(
      runProcess({ process, cwd, onStart: link.open, onStdout: link.receive }).pipe(
        Effect.tap((end) => Effect.sync(() => link.lost(crashOf(displayName, process.bin, end, log)))),
      ),
    ),
    (program) => {
      const goodbye = Effect.suspend(() => {
        link.end();
        return Fiber.await(program).pipe(Effect.timeoutOption(GOODBYE));
      });
      return use.pipe(
        Effect.tap(() => goodbye),
        Effect.tapError(() => goodbye),
      );
    },
    (program) => Fiber.interrupt(program),
  );

/** Getting ready takes seconds. The turn's own time is for the prompt. */
export const gettingReady = <A>(displayName: string, work: Effect.Effect<A, TurnFailure>, duration: Duration.Input = "60 seconds"): Effect.Effect<A, TurnFailure> =>
  Effect.timeoutOrElse(work, { duration, orElse: () => Effect.fail(turnFailure("crashed", `${displayName} did not answer while it was starting`)) });
