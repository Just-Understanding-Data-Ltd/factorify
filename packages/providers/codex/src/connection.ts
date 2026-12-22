/** The JSON-RPC between this provider and `codex app-server`: one message a line, over its standard input and output. */
import { lenient, lineReader, type TurnFailure } from "@tx-agent-kit/provider-core";
import type { ProcessInput } from "@tx-agent-kit/provider-core/node";
import { Data, Effect, Option, Schema } from "effect";
import type { ClientNotification } from "./generated/ClientNotification";
import type { ClientRequest } from "./generated/ClientRequest";

const METHOD_NOT_FOUND = -32601;

const decodeMessage = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: lenient(Schema.Union([Schema.String, Schema.Number])),
      method: lenient(Schema.String),
      params: Schema.optionalKey(Schema.Json),
      result: Schema.optionalKey(Schema.Json),
      error: lenient(Schema.Struct({ message: lenient(Schema.String) })),
    }),
  ),
);

type Method = ClientRequest["method"];
export type ParamsOf<M extends Method> = Extract<ClientRequest, { readonly method: M }>["params"];

/** Codex answered a request with an error. */
export class Refusal extends Data.TaggedError("Refusal")<{ readonly method: Method; readonly message: string }> {}

type Answer = Effect.Effect<Schema.Json, Refusal | TurnFailure>;

export interface Connection {
  readonly request: <M extends Method>(method: M, params: ParamsOf<M>) => Answer;
  readonly notify: (message: ClientNotification) => void;
  /** Hand over the program's input. What was sent before goes out first. */
  readonly open: (input: ProcessInput) => void;
  readonly receive: (text: string) => void;
  /** Close the program's input, which tells it to save its conversations and end. */
  readonly end: () => void;
  /** The program has gone: everything still waiting for it, and all that comes later, fails with this. */
  readonly lost: (failure: TurnFailure) => void;
}

export interface Listener {
  readonly onNotice: (method: string, params: Schema.Json | undefined) => void;
  readonly onLost: (failure: TurnFailure) => void;
}

export const makeConnection = ({ onNotice, onLost }: Listener): Connection => {
  const waiting = new Map<string | number, { readonly method: Method; readonly resume: (answer: Answer) => void }>();
  const unsent: Array<string> = [];
  let input: ProcessInput | undefined;
  let gone: TurnFailure | undefined;
  let lastId = 0;

  const send = (message: object) => {
    const line = `${JSON.stringify(message)}\n`;
    if (input === undefined) unsent.push(line);
    else input.write(line);
  };

  const readLine = (line: string) => {
    // A line that is no message is not for us.
    const message = Option.getOrUndefined(decodeMessage(line));
    if (message === undefined) return;
    const { id, method, params, result, error } = message;
    if (method !== undefined) {
      if (id === undefined) return onNotice(method, params);
      // Codex asks for approvals, answers and tools this way. Nobody is there to give any, so all are refused.
      return send({ id, error: { code: METHOD_NOT_FOUND, message: `${method} is not supported` } });
    }
    const asked = id === undefined ? undefined : waiting.get(id);
    if (id === undefined || asked === undefined) return;
    waiting.delete(id);
    asked.resume(error ? Effect.fail(new Refusal({ method: asked.method, message: error.message || "no reason was given" })) : Effect.succeed(result ?? null));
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
    notify: send,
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
      onLost(failure);
    },
  };
};
