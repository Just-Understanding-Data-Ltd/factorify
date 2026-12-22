import {
  buildInstrumentationJsonSchema,
  INSTRUMENTATION_SCHEMA_VERSION,
} from "@tx-agent-kit/application/control-plane";
import { CONTROL_PLANE_ENDPOINTS, requestSchemas } from "./api-docs-derived";

export { CONTROL_PLANE_ENDPOINTS };

const extractPathParams = (pathTemplate: string): ReadonlyArray<object> =>
  Array.from(pathTemplate.matchAll(/\{([^}]+)\}/g)).flatMap((m) =>
    m[1] === undefined
      ? []
      : [{ name: m[1], in: "path", required: true, schema: { type: "string" } }],
  );

export const buildOpenApiSpec = () => {
  const schemas = requestSchemas();

  const paths: Record<string, Record<string, object>> = {};
  for (const ep of CONTROL_PLANE_ENDPOINTS) {
    const methodKey = ep.method.toLowerCase();
    const pathParams = extractPathParams(ep.path);
    const queryParams = (ep.queryParams ?? []).map((q) => ({
      name: q.name,
      in: "query",
      required: false,
      description: q.description,
      schema: { type: "string" },
    }));
    const allParams = [...pathParams, ...queryParams];
    const okCode = String(ep.successStatus ?? 200);
    const responses: Record<string, object> = {
      [okCode]: { description: "Success" },
      "400": { description: "Validation failed (ControlPlaneError bad_request)" },
      "404": { description: "Resource not found" },
      ...(ep.auth === "worker-bearer" ? { "401": { description: "Missing or invalid worker Bearer token" } } : {}),
      ...ep.extraStatuses,
    };

    const requestBody = ep.requestSchemaName
      ? {
          required: ep.requestBodyRequired ?? true,
          content: {
            [ep.requestContentType ?? "application/json"]: {
              schema: { $ref: `#/components/schemas/${ep.requestSchemaName}` },
            },
          },
        }
      : ep.requestContentType
        ? {
            required: ep.requestBodyRequired ?? true,
            content: {
              [ep.requestContentType]: {
                schema: { type: "string" },
              },
            },
          }
        : undefined;

    const op: Record<string, object | string | ReadonlyArray<object>> = {
      tags: [ep.tag],
      summary: ep.summary,
      description: ep.description,
      ...(ep.auth === "worker-bearer"
        ? { security: [{ workerBearer: [] }] }
        : ep.auth === "tailscale-operator"
          ? { security: [{ operatorBearer: [] }, { operatorBasic: [] }, {}] }
          : {}),
      ...(allParams.length > 0 ? { parameters: allParams } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses,
    };
    const existing = paths[ep.path] ?? {};
    existing[methodKey] = op;
    paths[ep.path] = existing;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Factorify Control Plane & Worker API",
      version: "1.0.0",
      description:
        "Auto-generated directly from Factorify Effect 4.2.1 runtime Schemas. Covers outbound worker lifecycle, TCP AIMD backpressure, lease fencing, keyset-paginated runs, W3C spans, standardized instrumentation events, DurableDeferred approvals, and immutable audit logs.",
    },
    servers: [{ url: "http://127.0.0.1:4310", description: "Local / Tailscale Control Plane" }],
    components: {
      securitySchemes: {
        workerBearer: { type: "http", scheme: "bearer", description: "Constant-time verified FACTORIFY_WORKER_TOKEN" },
        operatorBearer: { type: "http", scheme: "bearer", description: "FACTORIFY_OPERATOR_TOKEN; asked for only when the server has one" },
        operatorBasic: { type: "http", scheme: "basic", description: "Any user name, with FACTORIFY_OPERATOR_TOKEN as the password: how a browser signs in" },
      },
      schemas,
    },
    paths,
  };
};

export const renderInstrumentationMarkdown = (): string => {
  const schema = buildInstrumentationJsonSchema();
  return [
    "# Factorify Standardized Instrumentation Specification",
    "",
    `> **Auto-synced from code (schemaVersion \`${INSTRUMENTATION_SCHEMA_VERSION}\`):** Generated directly from \`packages/domains/factory-runs/src/instrumentation-schema.ts\` and enforced by \`apps/control-plane/src/docs-sync.test.ts\`.`,
    "",
    "## Architecture",
    "",
    "- Every lifecycle transition of the control plane, a worker (`studio-worker`), the CLI and the workbench emits a schema-validated `FactoryEventEnvelope`.",
    "- Events persist in the append-only SQLite `factory_events` table (guarded by `BEFORE UPDATE` / `BEFORE DELETE` immutability triggers) with composite keyset cursor indexes (`occurred_at DESC, event_id DESC`).",
    "- Every event with a `runId` automatically carries a deterministic W3C 32-hex `traceId` matching `run_spans` and OTLP exports.",
    "- Query live via `GET /v1/events/log?eventType=run_created&runId=...`, inspect the live Draft 2020-12 JSON Schema at `GET /v1/events/schema`, or ingest worker/UI events via `POST /v1/events/ingest`.",
    "",
    "## FactoryEventEnvelope JSON Schema (Draft 2020-12)",
    "",
    "```json",
    JSON.stringify(schema, null, 2),
    "```",
    "",
  ].join("\n");
};

export const renderWorkerApiMarkdown = (): string => {
  const spec = buildOpenApiSpec();
  const lines: Array<string> = [
    "# Factorify Worker & Control Plane API Reference",
    "",
    "> **Auto-synced from code:** Generated directly from `packages/application/src/control-plane/schemas.ts` and `packages/domains/factory-runs/src/instrumentation-schema.ts` via Effect `Schema.toJsonSchemaDocument`. Run `pnpm docs:sync` after any schema or endpoint change.",
    "",
    "## Worker Lifecycle & Reliability Protocol",
    "",
    "```text",
    "Boot -> POST /v1/workers/register (exponential backoff) + emit worker_booted",
    "     -> Loop every 15s: POST /v1/workers/{id}/heartbeat (re-register ONLY on HTTP 404)",
    "     -> Reserve slot BEFORE POST /v1/workers/{id}/claim (SQLite BEGIN IMMEDIATE)",
    "     -> Every 30s while running: POST /v1/workers/{id}/renew-lease (+90s TTL; abort job if renewed=false; stop and complete if cancelRequested=true)",
    "     -> Finish: retry POST /v1/workers/{id}/complete (lease-fenced 409; stops on 404/409) BEFORE cleaning scratch",
    "     -> SIGTERM/SIGINT: drain -> await inFlight===0 -> deregister",
    "```",
    "",
    "## Security & Error Contract",
    "",
    "- **Worker endpoints** require constant-time verified `Authorization: Bearer <FACTORIFY_WORKER_TOKEN>` (returns `401` on mismatch).",
    "- **Operator endpoints**, the workbench, the live event stream and media ask for `FACTORIFY_OPERATOR_TOKEN` when it is set (otherwise `401`): send `Authorization: Bearer <token>`, or sign in from a browser with any user name and the token as the password. It is required when `FACTORIFY_BIND_HOST` is not loopback (the default is `127.0.0.1`) or `FACTORIFY_ALLOWED_HOSTS` is set. Workers may also call the run hierarchy, event ingest and drain routes with their own token. Cross-site browser requests that change state are refused.",
    "- **Host check**: bound to loopback, the control plane only answers requests addressed to a loopback name (`127.0.0.1`, `localhost`, `[::1]`) or one listed in `FACTORIFY_ALLOWED_HOSTS` (comma-separated); any other Host gets 421, which blocks DNS rebinding.",
    '- **Error payload shape:** `{"error": "...", "code": "bad_request | unauthorized | not_found | conflict | db_error | external_error"}`.',
    "",
    "## Calling the Control Plane from the CLI and over MCP",
    "",
    "Every use-case route below is described once, in the browser-safe catalog at `@tx-agent-kit/application/control-plane/catalog` (id, summary, auth, method, path and input schema). The typed client, the CLI and the MCP endpoint are all derived from it, so a new use case reaches all three without further code.",
    "",
    "- **`factorify cp list`** prints every use case as `id  METHOD path  summary` (`--json` for the full catalog). **`factorify cp <use-case-id> [--field value ...] [--json '{...}']`** calls one: `--json` gives the base input and each `--field` sets one field as text. The input is checked against the use case's schema before anything is sent; a refusal prints the same `{\"error\", \"code\":\"bad_request\"}` body the server would. `FACTORIFY_WORKER_TOKEN` is sent as the Bearer token when set. Example: `factorify cp schedules.get --scheduleId sch_123`.",
    "- **`POST /v1/mcp`** is a stateless MCP endpoint (streamable HTTP, JSON responses). It lists one tool per use case, named after its id with dots as underscores (`schedules.get` becomes `schedules_get`), with the input as JSON Schema and read-only, destructive and idempotent hints. A tool call runs the use case through the same path as its HTTP route: worker tools need the same `Authorization: Bearer` header on the MCP request, the cross-site and Host checks apply, and a failure returns the route's `{\"error\", \"code\"}` body as an error result, with the HTTP status in `_meta.httpStatus`. Register it with an MCP client as an HTTP server at `$FACTORIFY_URL/v1/mcp`.",
    "",
    "## Endpoints",
    "",
  ];

  for (const ep of CONTROL_PLANE_ENDPOINTS) {
    lines.push(`### \`${ep.method} ${ep.path}\``);
    lines.push("");
    lines.push(`**${ep.summary}** (${ep.tag}, auth: \`${ep.auth}\`)`);
    lines.push("");
    lines.push(ep.description);
    lines.push("");
    if (ep.requestSchemaName) lines.push(`- **Request Schema:** \`${ep.requestSchemaName}\``);
    if (ep.queryParams && ep.queryParams.length > 0) {
      lines.push("- **Query Parameters:**");
      for (const q of ep.queryParams) lines.push(`  - \`${q.name}\`: ${q.description}`);
    }
    lines.push("");
    lines.push("```bash");
    lines.push(ep.curlExample);
    lines.push("```");
    lines.push("");
    lines.push(ep.responseExample ? `Response (${ep.successStatus ?? 200}): \`${ep.responseExample}\`` : `Response: ${ep.successStatus ?? 200}`);
    lines.push("");
  }

  lines.push("## Effect Runtime Schemas (Draft 2020-12 JSON Schema)");
  lines.push("");
  for (const [name, schemaObj] of Object.entries(spec.components.schemas)) {
    lines.push(`### \`${name}\``);
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(schemaObj, null, 2));
    lines.push("```");
    lines.push("");
  }
  return lines.join("\n");
};

const escHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export const renderInteractiveDocsHtml = (): string => {
  const spec = buildOpenApiSpec();
  const cards = CONTROL_PLANE_ENDPOINTS.map((ep) => {
    const schemaJson = ep.requestSchemaName
      ? JSON.stringify(spec.components.schemas[ep.requestSchemaName] ?? {}, null, 2)
      : null;
    const badgeColor =
      ep.method === "GET"
        ? "color:#34d399;border-color:#065f46"
        : ep.method === "PUT"
          ? "color:#fbbf24;border-color:#78350f"
          : "color:#e4e4e7;border-color:#3f3f46";
    return `<section id="${escHtml(`${ep.method}-${ep.path}`)}" class="card">
      <div class="row">
        <span class="method" style="${badgeColor}">${ep.method}</span>
        <code class="path">${escHtml(ep.path)}</code>
        <span class="tag">${escHtml(ep.tag)}</span>
        <span class="auth">${escHtml(ep.auth)}</span>
      </div>
      <h3>${escHtml(ep.summary)}</h3>
      <p>${escHtml(ep.description)}</p>
      <div class="code-wrap"><button type="button" class="copy-curl" data-copy-curl="1">Copy</button><pre class="code">${escHtml(ep.curlExample)}</pre></div>
      ${schemaJson ? `<details><summary>Request Schema: ${escHtml(ep.requestSchemaName ?? "")}</summary><pre class="code">${escHtml(schemaJson)}</pre></details>` : ""}
      <div class="resp">Response (${ep.successStatus ?? 200})${ep.responseExample ? `: <code>${escHtml(ep.responseExample)}</code>` : ""}</div>
    </section>`;
  }).join("\n");

  const navLinks = CONTROL_PLANE_ENDPOINTS.map(
    (ep) =>
      `<a href="#${escHtml(`${ep.method}-${ep.path}`)}"><span class="m">${ep.method}</span> ${escHtml(ep.path)}</a>`,
  ).join("");

  return `<!doctype html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Factorify API Docs (Auto-Synced)</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#09090b;color:#f4f4f5;font:14px/1.55 Inter,ui-sans-serif,system-ui,sans-serif;display:flex;min-height:100vh}
  aside{width:290px;flex-shrink:0;border-right:1px solid #27272a;padding:20px 14px;position:sticky;top:0;height:100vh;overflow:auto;background:#09090b}
  aside h1{font-size:15px;margin:0 0 4px;font-weight:600}
  aside p{font-size:12px;color:#71717a;margin:0 0 14px}
  aside a{display:block;color:#a1a1aa;text-decoration:none;font:12px/1.4 ui-monospace,monospace;padding:5px 8px;border-radius:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  aside a:hover{background:#18181b;color:#fff}
  aside .m{color:#e4e4e7;font-weight:600;margin-right:4px}
  main{flex:1;max-width:980px;padding:28px 32px}
  .top{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #27272a;padding-bottom:16px;margin-bottom:24px;flex-wrap:wrap;gap:12px}
  .btn{display:inline-block;padding:6px 12px;border-radius:6px;border:1px solid #27272a;color:#e4e4e7;text-decoration:none;font-size:12px;background:#111113}
  .btn:hover{background:#18181b}
  .card{background:#111113;border:1px solid #27272a;border-radius:8px;padding:16px 18px;margin-bottom:16px}
  .row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
  .method{font:600 11px ui-monospace,monospace;padding:2px 7px;border-radius:4px;border:1px solid #3f3f46}
  .path{font:600 13px ui-monospace,monospace;color:#fff}
  .tag,.auth{font-size:11px;color:#a1a1aa;border:1px solid #27272a;padding:1px 7px;border-radius:999px}
  h3{margin:4px 0 6px;font-size:15px;font-weight:600}
  p{margin:0 0 10px;color:#a1a1aa;font-size:13px}
  .code-wrap{position:relative;margin:8px 0}
  .copy-curl{position:absolute;top:6px;right:6px;background:#18181b;color:#d4d4d8;border:1px solid #3f3f46;border-radius:4px;font-size:11px;padding:2px 8px;cursor:pointer}
  .copy-curl:hover{background:#27272a;color:#fff}
  .code{background:#09090b;border:1px solid #27272a;border-radius:6px;padding:10px 56px 10px 12px;overflow:auto;white-space:pre-wrap;word-break:break-word;font:12px/1.45 ui-monospace,monospace;color:#d4d4d8;margin:0}
  details summary{cursor:pointer;color:#a1a1aa;font-size:12px;margin:6px 0}
  .resp{font-size:12px;color:#71717a;margin-top:8px}
  .resp code{color:#d4d4d8}
  @media(max-width:860px){body{display:block}aside{position:static;width:100%;height:auto;border-right:0;border-bottom:1px solid #27272a}}
</style>
</head>
<body>
  <aside>
    <h1>Factorify API Docs</h1>
    <p>Auto-synced from Effect 4.2.1 Schemas</p>
    <div style="margin-bottom:12px;display:flex;gap:6px;flex-wrap:wrap">
      <a class="btn" href="/" style="display:inline-block">Dashboard</a>
      <a class="btn" href="/v1/openapi.json" style="display:inline-block">OpenAPI 3.1</a>
      <a class="btn" href="/v1/events/schema" style="display:inline-block">Events Schema</a>
    </div>
    ${navLinks}
  </aside>
  <main>
    <div class="top">
      <div>
        <h2 style="margin:0;font-size:20px">Worker &amp; Control Plane API</h2>
        <div style="color:#71717a;font-size:12px">Single source of truth: packages/application/src/control-plane/schemas.ts &amp; instrumentation.ts (${CONTROL_PLANE_ENDPOINTS.length} endpoints)</div>
      </div>
      <a class="btn" href="/v1/openapi.json">Download openapi.json</a>
    </div>
    ${cards}
  </main>
  <script>
    document.addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('[data-copy-curl]') : null;
      if (!btn) return;
      var pre = btn.nextElementSibling;
      if (pre && navigator.clipboard) {
        navigator.clipboard.writeText(pre.textContent || '');
        btn.textContent = 'Copied';
        setTimeout(function () { btn.textContent = 'Copy'; }, 1200);
      }
    });
  </script>
</body>
</html>`;
};
