/**
 * The MCP surface of the control-plane use cases: `POST /v1/mcp`, stateless streamable HTTP with
 * JSON responses. The tools are derived from the catalog in the application layer; a tool call
 * runs its use case through `invokeUseCase`, the path the HTTP routes take, so it needs the same
 * bearer token, identifies the caller the same way and fails with the same `{ error, code }`. Only an
 * operator or a worker is answered at all, and both are shown every tool. The server's Host and
 * cross-site checks run before this handler, as for any other POST.
 */
import type { ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Option, Schema } from "effect";
import {
  type ControlPlaneDeps,
  type ControlPlaneError,
  decodeMcpArguments,
  deriveControlPlaneMcpTools,
  findCatalogEntry,
  refuse,
  type RegisteredUseCase,
} from "@factorify/application/control-plane";
import type { HttpCtx } from "./http-ctx";
import { BASE_SECURITY_HEADERS, type ControlPlaneTokens, errorResponse, logServerError, sendJson, verifyOperatorOrWorker } from "./http-security";
import { invokeUseCase } from "./use-case-http";

const MCP_PATH = "/v1/mcp";

/** Headers that describe the Node connection rather than the request; the body is passed whole. */
const HOP_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "host"]);

const decodeJsonObjectText = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject));

/** A tool result carrying the JSON body and status the HTTP route would answer with. A client holds structured content to the tool's output schema, so a failure is text alone. */
const toolResult = (httpStatus: number, body: object): CallToolResult => {
  const text = JSON.stringify(body);
  const isError = httpStatus >= 400;
  return {
    content: [{ type: "text", text }],
    ...(isError ? {} : Option.match(decodeJsonObjectText(text), { onNone: () => ({}), onSome: (json) => ({ structuredContent: json }) })),
    isError,
    _meta: { httpStatus },
  };
};

const failureResult = (err: ControlPlaneError): CallToolResult => {
  const { status, body } = errorResponse(err);
  return toolResult(status, body);
};

/** Copy the transport's answer onto the Node response, with the headers every answer carries. */
const writeResponse = async (res: ServerResponse, response: Response): Promise<void> => {
  const headers: Record<string, string> = { ...BASE_SECURITY_HEADERS };
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  const text = await response.text();
  res.writeHead(response.status, headers);
  res.end(text);
};

export const makeUseCaseMcp = (
  useCases: ReadonlyArray<RegisteredUseCase>,
  deps: ControlPlaneDeps,
  tokens: ControlPlaneTokens,
  runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>,
) => {
  const tools = deriveControlPlaneMcpTools();
  const routes = new Map(
    tools.flatMap((tool) => {
      const useCase = useCases.find((candidate) => candidate.id === tool.useCaseId);
      const entry = findCatalogEntry(tool.useCaseId);
      return useCase && entry ? [[tool.name, { useCase, entry }] as const] : [];
    }),
  );

  const callTool = (name: string, args: object, authHeader: string | undefined): Promise<CallToolResult> => {
    const route = routes.get(name);
    if (!route) return Promise.resolve(failureResult(refuse("not_found", `Unknown tool: ${name}`)));
    const readInput = Schema.decodeUnknownEffect(Schema.JsonObject)(args).pipe(
      Effect.mapError(
        () => refuse("bad_request", `${route.entry.id}: arguments must be a JSON object`),
      ),
      Effect.tap((json) => route.useCase.checkPrecondition(deps, json)),
      Effect.flatMap((json) => decodeMcpArguments(route.entry, json)),
    );
    return runPromise(
      invokeUseCase(route.useCase, deps, tokens, authHeader, readInput).pipe(
        Effect.map((outcome) => toolResult(outcome.httpStatus, outcome.output)),
        Effect.tapCause(logServerError),
        Effect.catch((err) => Effect.succeed(failureResult(err))),
        Effect.catchCause(() => Effect.succeed(toolResult(500, { error: "Internal server error" }))),
      ),
    );
  };

  const serve = async (ctx: HttpCtx): Promise<void> => {
    const server = new Server({ name: "factorify-control-plane", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map(({ name, title, description, inputSchema, outputSchema, annotations }) => ({
        name,
        title,
        description,
        inputSchema,
        ...(outputSchema === undefined ? {} : { outputSchema }),
        annotations,
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => callTool(params.name, params.arguments ?? {}, ctx.authHeader));
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(ctx.req.headers)) {
        if (HOP_HEADERS.has(name)) continue;
        for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
      }
      const response = await transport.handleRequest(
        new Request(`http://control-plane${MCP_PATH}`, { method: ctx.method, headers, body: ctx.bodyText }),
      );
      await writeResponse(ctx.res, response);
    } finally {
      await server.close();
    }
  };

  /** Serves `/v1/mcp`; any other path is left to the next handler. */
  return (ctx: HttpCtx): Effect.Effect<boolean, ControlPlaneError> => {
    if (ctx.pathname !== MCP_PATH) return Effect.succeed(false);
    return Effect.gen(function* () {
      yield* verifyOperatorOrWorker(ctx.authHeader, tokens);
      // Stateless: there is no server-sent event stream to open or session to end.
      if (ctx.method !== "POST") {
        sendJson(ctx.res, 405, { error: "The MCP endpoint takes POST only", code: "bad_request" });
        return true;
      }
      yield* Effect.tryPromise({
        try: () => serve(ctx),
        catch: (cause) => refuse("external_error", `MCP transport failed: ${String(cause)}`),
      });
      return true;
    });
  };
};
