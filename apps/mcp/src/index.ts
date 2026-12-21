import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Option, Schema } from "effect";
import {
  CapabilitySchema,
  deriveMcpTools,
} from "@tx-agent-kit/application/api";
import { traceCarrier, type EdgeEnv } from "@tx-agent-kit/runtime";

const tools = deriveMcpTools();

/** The bindings the MCP worker reads: the app origin and the API service. */
type McpEnv = Pick<EdgeEnv, "APP_URL"> & {
  readonly API: { fetch(request: Request): Promise<Response> };
};

const decodeJsonOption = Schema.decodeOption(Schema.fromJsonString(Schema.Json));
const decodeCapabilities = Schema.decodeOption(
  Schema.fromJsonString(Schema.Array(CapabilitySchema)),
);

const FORWARDED_AUTH_HEADERS = ["authorization", "cookie", "x-api-key"] as const;

const isSafePathSegment = (value: string): boolean => {
  if (value.length === 0 || value === "." || value === "..") return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0xd800 && code <= 0xdfff) ||
      value[i] === "/" ||
      value[i] === "\\" ||
      value[i] === "%"
    ) {
      return false;
    }
  }
  return true;
};

const bodySchemaHasProperty = (
  tool: (typeof tools)[number],
  key: string,
): boolean => {
  const bodySchema = tool.inputSchema.properties.body;
  if (!bodySchema || typeof bodySchema !== "object") return false;
  const props = bodySchema.properties;
  return (
    props !== null &&
    props !== undefined &&
    typeof props === "object" &&
    !Array.isArray(props) &&
    Object.hasOwn(props, key)
  );
};

const mcpError = (message: string, status = 400) => ({
  content: [
    {
      type: "text" as const,
      text: JSON.stringify({ status, error: message }),
    },
  ],
  isError: true,
});

export default {
  async fetch(
    request: Request,
    env: McpEnv,
    ctx: Pick<ExecutionContext, "waitUntil">,
  ) {
    const appOrigin = new URL(env.APP_URL).origin;
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== appOrigin)
      return Response.json({ error: "Origin rejected" }, { status: 403 });

    let transportRequest = request;
    if (request.method === "POST") {
      const bodyText = await request.text();
      // Unparseable bodies fall through so the transport returns its JSON-RPC parse error.
      const parsed = decodeJsonOption(bodyText);
      if (Option.isSome(parsed) && Array.isArray(parsed.value)) {
        return Response.json(
          { error: "JSON-RPC batch requests are not supported" },
          { status: 400 },
        );
      }
      transportRequest = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: bodyText,
      });
    }

    const headers = new Headers({
      "Content-Type": "application/json",
      Origin: appOrigin,
    });
    for (const key of FORWARDED_AUTH_HEADERS) {
      const value = request.headers.get(key);
      if (value) headers.set(key, value);
    }
    const trace = traceCarrier(request.headers);
    if (trace) {
      headers.set("traceparent", trace.traceparent);
      if (trace.tracestate) headers.set("tracestate", trace.tracestate);
    }

    const selection = new URL(request.url).searchParams;
    const capabilitiesUrl = new URL("/api/capabilities", appOrigin);
    for (const key of ["tenantId", "workspaceId"] as const) {
      const value = selection.get(key);
      if (value) capabilitiesUrl.searchParams.set(key, value);
    }

    // One authenticated capability discovery; there is no separate /api/identity pre-flight.
    const discovery = await env.API.fetch(
      new Request(capabilitiesUrl, { headers }),
    );
    if (discovery.status === 401) {
      return Response.json(
        { error: "Authentication required" },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${appOrigin}/.well-known/oauth-protected-resource/mcp"`,
          },
        },
      );
    }
    if (!discovery.ok) {
      return new Response(await discovery.text(), {
        status: discovery.status,
        headers: { "content-type": "application/json" },
      });
    }

    const decodedCapabilities = decodeCapabilities(await discovery.text());
    if (Option.isNone(decodedCapabilities)) {
      return Response.json(
        { error: "Capability discovery returned an invalid response" },
        { status: 502 },
      );
    }
    const capabilities = decodedCapabilities.value;
    const selectedWorkspaceId = selection.get("workspaceId");
    const available = tools.filter(
      (tool) =>
        !(selectedWorkspaceId && tool.name === "workspace_createWorkspace") &&
        capabilities.some(
          (capability) =>
            capability.id === tool.operation &&
            capability.surfaces.includes("mcp"),
        ),
    );

    const server = new Server(
      { name: "tx-agent-kit-edge", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: available.map((tool) => ({
        name: tool.name,
        description: tool.description,
        annotations: tool.annotations,
        inputSchema: { ...tool.inputSchema, type: "object" as const },
      })),
    }));

    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const tool = available.find((item) => item.name === params.name);
      if (!tool) throw new Error("Unknown tool");
      const args = { ...params.arguments };
      const unknownKeys = Object.keys(args).filter(
        (key) => !Object.hasOwn(tool.inputSchema.properties, key),
      );
      if (unknownKeys.length > 0) {
        const hint = Object.hasOwn(tool.inputSchema.properties, "body")
          ? " Request fields belong inside body."
          : "";
        return mcpError(`Unknown arguments: ${unknownKeys.join(", ")}.${hint}`, 400);
      }
      if (tool.inputSchema.required.includes("body") && args.body === undefined) {
        return mcpError("Missing argument body.", 400);
      }
      const rawBody = args.body;
      if (
        rawBody !== undefined &&
        (rawBody === null ||
          typeof rawBody !== "object" ||
          Array.isArray(rawBody))
      ) {
        return mcpError("Tool body must be a JSON object.", 400);
      }
      const bodyEntries =
        rawBody !== undefined ? new Map(Object.entries(rawBody)) : undefined;
      if (
        selectedWorkspaceId &&
        /\/workspaces\/\{id\}(?:\/|$)/.test(tool.path)
      ) {
        if (args.id !== undefined && args.id !== selectedWorkspaceId) {
          return mcpError("Arguments do not match the selected MCP context.", 400);
        }
        if (args.id === undefined) {
          args.id = selectedWorkspaceId;
        }
      }
      for (const key of ["tenantId", "workspaceId"] as const) {
        const selected = selection.get(key);
        if (!selected) continue;
        if (args[key] !== undefined && args[key] !== selected) {
          return mcpError("Arguments do not match the selected MCP context.", 400);
        }
        if (tool.path.includes(`{${key}}`) && args[key] === undefined) {
          args[key] = selected;
        }
        if (bodyEntries !== undefined) {
          if (
            bodyEntries.has(key) &&
            bodyEntries.get(key) !== undefined &&
            bodyEntries.get(key) !== selected
          ) {
            return mcpError(
              "Arguments do not match the selected MCP context.",
              400,
            );
          }
          if (
            bodyEntries.get(key) === undefined &&
            bodySchemaHasProperty(tool, key)
          ) {
            bodyEntries.set(key, selected);
          }
        }
      }
      if (bodyEntries !== undefined) {
        args.body = Object.fromEntries(bodyEntries);
      }

      let pathError: string | undefined;
      const path = tool.path.replace(/\{([^}]+)\}/g, (_, key: string) => {
        const rawValue = args[key];
        if (typeof rawValue !== "string") {
          pathError ??= `Missing parameter ${key}`;
          return "";
        }
        if (!isSafePathSegment(rawValue)) {
          pathError ??= `Invalid path parameter ${key}`;
          return "";
        }
        try {
          return encodeURIComponent(rawValue);
        } catch {
          pathError ??= `Invalid path parameter ${key}`;
          return "";
        }
      });
      if (pathError) return mcpError(pathError, 400);

      let target: URL;
      try {
        target = new URL(path, appOrigin);
      } catch {
        return mcpError("Invalid request target", 400);
      }
      if (target.origin !== appOrigin || target.pathname !== path) {
        return mcpError("Path normalization rejected", 400);
      }
      if (tool.method === "GET") {
        for (const [key, value] of Object.entries(args)) {
          if (!tool.path.includes(`{${key}}`) && value !== undefined) {
            target.searchParams.set(key, String(value));
          }
        }
      }

      const response = await env.API.fetch(
        new Request(target, {
          method: tool.method,
          headers,
          ...(["GET", "DELETE"].includes(tool.method)
            ? {}
            : { body: JSON.stringify(args.body ?? {}) }),
        }),
      );
      return {
        content: [{ type: "text" as const, text: await response.text() }],
        isError: !response.ok,
      };
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(transportRequest);
    } finally {
      ctx.waitUntil(server.close());
    }
  },
} satisfies ExportedHandler<EdgeEnv>;
