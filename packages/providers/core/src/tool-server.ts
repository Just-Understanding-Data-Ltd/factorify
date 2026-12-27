/**
 * Lends an agent's program the tools of one turn, over the Model Context Protocol
 * (https://modelcontextprotocol.io). The server lives as long as the turn, on this machine only, and
 * answers nobody without the turn's own token.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { ByteSize, Cause, Context, Effect, Layer, Option, Schema, type Scope } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { TurnFailure, TurnTool } from "./contract";
import { turnFailure } from "./failure";
import { HangLimit } from "./hang-watch";

/** What agents know the server by. Their names for its tools begin with it. */
export const TOOL_SERVER = "factorify";
/** Programs read the address and the token from these, so that neither is ever an argument others can read. */
export const TOOLS_URL = "FACTORIFY_TOOLS_URL";
export const TOOLS_TOKEN = "FACTORIFY_TOOLS_TOKEN";
/** For agents that would give up on a call by themselves: the turn's own time is the limit. */
export const TOOL_PATIENCE_SEC = 24 * 60 * 60;
/**
 * How often an agent that asks to hear of a call is told that it is still under way. Some have a limit on silence
 * that cannot be set for them, such as Kiro's of five minutes.
 */
const SIGN_OF_LIFE = "30 seconds";

const HOST = "127.0.0.1";
const MAX_CALL = ByteSize.mebibytes(4);
const PROTOCOLS = [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26, McpProtocol.v2026_07_28] as const;

type Variables = Readonly<Record<string, string>>;

export interface ToolServer {
  readonly url: string;
  /** Goes in the header `Authorization: Bearer <token>`. Never put it in an argument, which others can read. */
  readonly token: string;
  readonly names: ReadonlyArray<string>;
  /** A program's environment with the address and the token in it. */
  readonly within: (env: Variables) => Variables;
  /** Whether the agent has asked which tools there are. */
  readonly wasAsked: () => boolean;
}

/** An environment in which no proxy comes between a program and the server: it would be given the token. */
export const pastProxies = (env: Variables): Variables => {
  const direct = [env["no_proxy"] ?? env["NO_PROXY"], HOST].filter(Boolean).join(",");
  return { ...env, no_proxy: direct, NO_PROXY: direct };
};

const decodeInput = Schema.decodeUnknownEffect(Schema.JsonObject);
/** What a call says of itself, when its agent asks to hear of it. */
const decodeAsking = Schema.decodeUnknownOption(Schema.Struct({ progressToken: McpSchema.ProgressToken }));

/** A call whose agent hears that it is still under way, if it asked to. */
const withSignsOfLife = <A, E, R>({ notifications }: McpServer.McpServer["Service"], call: Effect.Effect<A, E, R>) =>
  Effect.flatMap(McpSchema.McpRequestContext, ({ requestMetadata }) => {
    const asking = Option.getOrUndefined(decodeAsking(requestMetadata));
    if (asking === undefined) return call;
    let progress = 0;
    const tell = Effect.suspend(() => notifications["notifications/progress"]({ ...asking, progress: (progress += 1) }));
    return Effect.raceFirst(call, Effect.forever(Effect.andThen(Effect.sleep(SIGN_OF_LIFE), tell)));
  });
const digest = (text: string) => createHash("sha256").update(text).digest();

/** Serve the tools until the scope closes, which also stops the calls under way. */
export const serveTools = (tools: ReadonlyArray<TurnTool>): Effect.Effect<ToolServer, TurnFailure, Scope.Scope> =>
  Effect.gen(function* () {
    const token = randomBytes(32).toString("base64url");
    const authorization = digest(`Bearer ${token}`);
    let asked = false;

    const source = Layer.unwrap(
      Effect.map(McpServer.McpServer, (server) =>
        McpServer.toolSource({
          list: Effect.sync(() => {
            asked = true;
            return tools.map(({ name, description, inputSchema }) => new McpSchema.Tool({ name, description, inputSchema: { ...inputSchema, type: "object" } }));
          }),
          call: (name, input) => {
            const tool = tools.find((each) => each.name === name);
            if (tool === undefined) return Effect.fail(new Cause.NoSuchElementError());
            return Effect.map(
              // It arrived as JSON.
              withSignsOfLife(server, Effect.flatMap(Effect.orDie(decodeInput(input)), tool.call)),
              ({ text, isError }) => new McpSchema.CallToolResult({ content: [{ type: "text", text }], isError }),
            );
          },
        }),
      ),
    );

    const server = createServer();
    const listening = yield* Layer.build(NodeHttpServer.layer(() => server, { host: HOST, port: 0 }));
    const { address } = Context.get(listening, HttpServer.HttpServer);
    const host = HttpServer.formatAddress(address).replace("http://", "");
    /** A page in a browser can reach this address too, but knows no token and names another host. */
    const guard = HttpRouter.middleware(
      (answer) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ headers }) => {
          if (headers["host"] !== host) return Effect.succeed(HttpServerResponse.empty({ status: 403 }));
          return timingSafeEqual(digest(headers["authorization"] ?? ""), authorization)
            ? Effect.provideService(answer, HttpServerRequest.MaxBodySize, MAX_CALL)
            : Effect.succeed(HttpServerResponse.empty({ status: 401 }));
        }),
      { global: true },
    );
    const endpoint = McpServer.layerHttp({
      name: TOOL_SERVER,
      version: "1",
      path: "/mcp",
      protocols: PROTOCOLS,
      allowSubscriptions: false,
      registrations: source,
    });
    yield* HttpRouter.serve(Layer.merge(endpoint, guard), { disableLogger: true, disableListenLog: true }).pipe(Layer.provide(Layer.succeedContext(listening)), Layer.build);
    // An agent may hold a connection open, which must not hold up the end of its turn.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
    );
    const url = `http://${host}/mcp`;
    return {
      url,
      token,
      names: tools.map(({ name }) => name),
      within: (env: Variables): Variables => ({ ...pastProxies(env), [TOOLS_URL]: url, [TOOLS_TOKEN]: token }),
      wasAsked: () => asked,
    };
  }).pipe(Effect.mapError((cause) => turnFailure("failed", `Could not serve the step's tools: ${String(cause)}`, { retryable: true })));

/** A turn with its tools served for as long as it runs, when it brings any. */
export const withTools = <A>(
  displayName: string,
  tools: ReadonlyArray<TurnTool> | undefined,
  use: (server: ToolServer | undefined) => Effect.Effect<A, TurnFailure>,
): Effect.Effect<A, TurnFailure> => {
  if (!tools?.length) return use(undefined);
  return Effect.scoped(
    Effect.gen(function* () {
      let calls = 0;
      const counted = <B>(call: Effect.Effect<B>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => (calls += 1)),
          () => call,
          () => Effect.sync(() => (calls -= 1)),
        );
      const server = yield* serveTools(tools.map((tool) => ({ ...tool, call: (input) => counted(tool.call(input)) })));
      const limit = yield* HangLimit;
      // The agent does nothing while a tool works for it.
      const answer = yield* Effect.provideService(use(server), HangLimit, { ...limit, isWaiting: () => calls > 0 || limit.isWaiting?.() === true });
      // It then answered without them, as if it had looked.
      return server.wasAsked() ? answer : yield* turnFailure("failed", `${displayName} answered without connecting to its tools`, { retryable: true });
    }),
  );
};
