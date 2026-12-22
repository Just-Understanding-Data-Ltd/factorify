import { lineReader, type TurnFailure, turnFailure } from "@tx-agent-kit/provider-core";
import type { ProcessInput } from "@tx-agent-kit/provider-core/node";
import { Data, Effect, Option, type Schema } from "effect";
import { decodeMessage, METHOD_NOT_FOUND, type RpcError, type RpcId } from "./wire";

/** The agent answered a request with an error. */
export class AgentRefusal extends Data.TaggedError("AgentRefusal")<{ readonly method: string; readonly error: RpcError }> {}

type Answer = Effect.Effect<Schema.Json, AgentRefusal | TurnFailure>;

export interface Connection {
  readonly request: (method: string, params: Schema.JsonObject) => Answer;
  readonly notify: (method: string, params: Schema.JsonObject) => void;
  /** Hand over the program's input. What was sent before goes out first. */
  readonly open: (input: ProcessInput) => void;
  readonly receive: (text: string) => void;
  /** Close the program's input. */
  readonly end: () => void;
  /** The program has gone: everything still waiting for it, and all that comes later, fails with this. */
  readonly lost: (failure: TurnFailure) => void;
}

/** JSON-RPC over a program's standard input and output, one message a line. */
export const makeConnection = (agent: {
  readonly onNotice: (method: string, params: Schema.Json | undefined) => void;
  /** Answers a request the agent makes; undefined for one it was never offered. */
  readonly onRequest: (method: string, params: Schema.Json | undefined) => Schema.JsonObject | undefined;
}): Connection => {
  const waiting = new Map<RpcId, { readonly method: string; readonly resume: (answer: Answer) => void }>();
  const unsent: Array<string> = [];
  let input: ProcessInput | undefined;
  let gone: TurnFailure | undefined;
  let lastId = 0;

  const send = (message: Schema.JsonObject) => {
    const line = `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
    if (input === undefined) unsent.push(line);
    else input.write(line);
  };

  const readLine = (line: string) => {
    // Some agents also print log lines here. A line that is no message is not for us.
    const message = Option.getOrUndefined(decodeMessage(line));
    if (message === undefined) return;
    const { id, method, params } = message;
    if (method !== undefined && id === undefined) return agent.onNotice(method, params);
    if (method !== undefined && id !== undefined) {
      const result = agent.onRequest(method, params);
      return send(result === undefined ? { id, error: { code: METHOD_NOT_FOUND, message: `${method} is not supported` } } : { id, result });
    }
    const asked = id === undefined ? undefined : waiting.get(id);
    if (id === undefined || asked === undefined) return;
    waiting.delete(id);
    asked.resume(message.error ? Effect.fail(new AgentRefusal({ method: asked.method, error: message.error })) : Effect.succeed(message.result ?? null));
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
    },
  };
};

const MAX_DETAIL_CHARS = 500;

/** What an agent's error says, with the detail most agents put beside a bare "Internal error". */
export const errorText = ({ message, data }: RpcError): string =>
  data === undefined || data === null ? message : `${message}: ${(typeof data === "string" ? data : JSON.stringify(data)).slice(0, MAX_DETAIL_CHARS)}`;

export const noAnswer = (displayName: string, method: string): TurnFailure =>
  turnFailure("crashed", `${displayName} did not answer ${method}`);
