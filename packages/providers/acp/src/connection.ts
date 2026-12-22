import type * as acp from "@agentclientprotocol/sdk";
import { lineReader, type TurnFailure } from "@tx-agent-kit/provider-core";
import type { ProcessInput } from "@tx-agent-kit/provider-core/node";
import { Data, Effect, Option, type Schema } from "effect";
import { decodeMessage, METHOD_NOT_FOUND, type RpcError, type RpcId } from "./wire";

/** The agent answered a request with an error. */
export class AgentRefusal extends Data.TaggedError("AgentRefusal")<{ readonly method: string; readonly error: RpcError }> {}

type Answer = Effect.Effect<Schema.Json, AgentRefusal | TurnFailure>;

export interface Connection {
  /** What an agent answers is whatever it sent: its types are only a promise, so each answer is still to be read. */
  readonly request: <M extends acp.AgentRequestMethod>(method: M, params: acp.AgentRequestParamsByMethod[M]) => Answer;
  readonly notify: <M extends acp.AgentNotificationMethod>(method: M, params: acp.AgentNotificationParamsByMethod[M]) => void;
  /** Hand over the program's input. What was sent before goes out first. */
  readonly open: (input: ProcessInput) => void;
  readonly receive: (text: string) => void;
  /** Close the program's input. */
  readonly end: () => void;
  /** The program has gone: everything still waiting for it, and all that comes later, fails with this. */
  readonly lost: (failure: TurnFailure) => void;
}

/** What a client does with the messages an agent sends unasked. A request with no answer here is one the agent was never offered. */
export interface Listener {
  readonly onUpdate?: (params: Schema.Json | undefined) => void;
  readonly onPermission?: (params: Schema.Json | undefined) => acp.RequestPermissionResponse;
}

const UPDATE = "session/update" satisfies acp.ClientNotificationMethod;
const PERMISSION = "session/request_permission" satisfies acp.ClientRequestMethod;
const jsonrpc = "2.0";

/** JSON-RPC over a program's standard input and output, one message a line. */
export const makeConnection = (listener: Listener): Connection => {
  const waiting = new Map<RpcId, { readonly method: string; readonly resume: (answer: Answer) => void }>();
  const unsent: Array<string> = [];
  let input: ProcessInput | undefined;
  let gone: TurnFailure | undefined;
  let lastId = 0;

  const send = (message: acp.AnyMessage) => {
    const line = `${JSON.stringify(message)}\n`;
    if (input === undefined) unsent.push(line);
    else input.write(line);
  };

  const readLine = (line: string) => {
    // Some agents also print log lines here. A line that is no message is not for us.
    const message = Option.getOrUndefined(decodeMessage(line));
    if (message === undefined) return;
    const { id, method, params } = message;
    if (id === undefined) return method === UPDATE ? listener.onUpdate?.(params) : undefined;
    if (method !== undefined) {
      const result = method === PERMISSION ? listener.onPermission?.(params) : undefined;
      return send(result === undefined ? { jsonrpc, id, error: { code: METHOD_NOT_FOUND, message: `${method} is not supported` } } : { jsonrpc, id, result });
    }
    const asked = waiting.get(id);
    if (asked === undefined) return;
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
        send({ jsonrpc, id, method, params });
        return Effect.sync(() => waiting.delete(id));
      }),
    notify: (method, params) => send({ jsonrpc, method, params }),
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
