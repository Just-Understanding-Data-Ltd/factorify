/** T3 Code's tools, called over MCP (https://modelcontextprotocol.io/specification/2025-06-18/basic/transports). */
import { eventData } from "@tx-agent-kit/provider-core";
import { Effect, Option, Schedule, Schema } from "effect";
import { type Reply, send, T3Error, type T3Server } from "./server";

const PROTOCOL_VERSION = "2025-06-18";
/** Longer than any wait that a tool is asked for. */
const TIMEOUT_MS = 30_000;

const Envelope = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
});
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));

const decodeResult = Schema.decodeUnknownOption(
  Schema.Struct({
    isError: Schema.optional(Schema.Boolean),
    structuredContent: Schema.optional(Schema.Json),
    content: Schema.optional(Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))),
  }),
);
const decodeProblem = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ message: Schema.String })));

export type Decodable = Schema.Top & { readonly DecodingServices: never };

export interface Mcp {
  /** Call a tool. Every one that starts something carries an id of its own, so a second try starts nothing twice. */
  readonly call: <S extends Decodable>(tool: string, input: Schema.JsonObject, answer: S) => Effect.Effect<S["Type"], T3Error>;
  readonly close: Effect.Effect<void>;
}

/** The message that answers ours: the whole reply, or one of its server-sent events. */
const answerTo = (id: number, { text }: Reply) =>
  [text, ...text.split(/\r?\n/).map(eventData)].flatMap((message) => Option.toArray(decodeEnvelope(message))).find((message) => message.id === id);

/** Begin a session with this token. Fails with `denied` when T3 does not accept it. */
export const openMcp = (server: T3Server, token: string): Effect.Effect<Mcp, T3Error> =>
  Effect.gen(function* () {
    let session: Readonly<Record<string, string>> = {};
    let lastId = 0;
    const headers = () => ({ "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...session });
    const post = (message: Schema.JsonObject) =>
      send(server, "/mcp", { method: "POST", headers: headers(), body: JSON.stringify({ jsonrpc: "2.0", ...message }), timeoutMs: TIMEOUT_MS }).pipe(
        Effect.flatMap((reply) =>
          reply.status === 401 || reply.status === 403
            ? Effect.fail(new T3Error({ kind: "denied", message: "T3 Code does not accept Factorify's sign-in" }))
            : Effect.succeed(reply),
        ),
      );
    const request = (method: string, params: Schema.JsonObject) =>
      Effect.gen(function* () {
        lastId += 1;
        const id = lastId;
        const reply = yield* post({ id, method, params });
        const answer = answerTo(id, reply);
        if (answer?.error) return yield* new T3Error({ kind: "refused", message: answer.error.message });
        if (answer?.result === undefined) return yield* new T3Error({ kind: "unreachable", message: `T3 Code gave no answer to ${method} (HTTP ${reply.status})` });
        return { result: answer.result, reply };
      });

    const { reply } = yield* request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "Factorify", version: "1" } });
    const sessionId = reply.headers.get("mcp-session-id");
    session = { "mcp-protocol-version": PROTOCOL_VERSION, ...(sessionId === null ? {} : { "mcp-session-id": sessionId }) };
    yield* post({ method: "notifications/initialized" });

    return {
      call: (tool, input, answer) =>
        Effect.gen(function* () {
          const { result } = yield* request("tools/call", { name: tool, arguments: input }).pipe(
            Effect.retry({ times: 1, schedule: Schedule.spaced("1 second"), while: ({ kind }) => kind === "unreachable" }),
          );
          const { isError, structuredContent, content = [] } = Option.getOrElse(decodeResult(result), () => ({ isError: true, structuredContent: undefined, content: undefined }));
          const text = content.map((part) => part.text ?? "").join("");
          if (isError) {
            const said = Option.match(decodeProblem(text), { onNone: () => text, onSome: ({ message }) => message });
            return yield* new T3Error({ kind: "refused", message: said || `T3 Code's ${tool} failed and did not say why` });
          }
          const misfit = () => new T3Error({ kind: "refused", message: `T3 Code answered ${tool} in a way that Factorify does not know. Its version may be too old or too new` });
          return structuredContent === undefined
            ? yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(answer))(text), misfit)
            : yield* Effect.mapError(Schema.decodeUnknownEffect(answer)(structuredContent), misfit);
        }),
      close: Effect.suspend(() => send(server, "/mcp", { method: "DELETE", headers: headers(), timeoutMs: 2_000 })).pipe(Effect.ignore),
    };
  });
