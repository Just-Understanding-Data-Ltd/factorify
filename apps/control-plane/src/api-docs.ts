import {
  buildInstrumentationJsonSchema,
  INSTRUMENTATION_SCHEMA_VERSION,
} from "@factorify/application/control-plane";
import { CONTROL_PLANE_ENDPOINTS } from "./api-docs-derived";
import type { EndpointSpec } from "./api-docs-transport";
import { escapeHtml } from "./http-security";

export { CONTROL_PLANE_ENDPOINTS };

const extractPathParams = (pathTemplate: string): ReadonlyArray<object> =>
  Array.from(pathTemplate.matchAll(/\{([^}]+)\}/g)).flatMap((m) =>
    m[1] === undefined
      ? []
      : [{ name: m[1], in: "path", required: true, schema: { type: "string" } }],
  );

/** What an endpoint asks for in the Authorization header. An empty entry means it also answers without one. */
const security = ({ auth, alsoFor }: EndpointSpec) => {
  if (auth === "worker-bearer") return { security: [{ workerBearer: [] }] };
  if (auth === "signed-webhook" || alsoFor === "anyone") return {};
  return { security: [{ operatorBearer: [] }, { operatorBasic: [] }, ...(alsoFor === "workers" ? [{ workerBearer: [] }] : []), {}] };
};

const responses = (endpoint: EndpointSpec): Record<string, object> => {
  const others: Readonly<Record<string, string>> = {
    400: "The request is not valid",
    404: "There is no such record",
    ...("security" in security(endpoint) ? { 401: "No token, or one that may not call this" } : {}),
    ...endpoint.otherStatuses,
  };
  const answer = endpoint.response && { content: { "application/json": { schema: { $ref: `#/components/schemas/${endpoint.response.schemaName}` } } } };
  return Object.fromEntries(
    Object.entries({ [endpoint.successStatus ?? 200]: "Success", ...others }).map(([status, description]) => [status, { description, ...(status.startsWith("2") ? answer : {}) }]),
  );
};

export const buildOpenApiSpec = () => {
  const paths: Record<string, Record<string, object>> = {};
  for (const endpoint of CONTROL_PLANE_ENDPOINTS) {
    const { method, path, tag, summary, description, queryParams = [], requestBody } = endpoint;
    const parameters = [
      ...extractPathParams(path),
      ...queryParams.map((query) => ({
        name: query.name,
        in: "query",
        required: query.required ?? false,
        description: query.description,
        schema: { type: "string" },
      })),
    ];
    paths[path] = {
      ...paths[path],
      [method.toLowerCase()]: {
        tags: [tag],
        summary,
        description,
        ...security(endpoint),
        ...(parameters.length > 0 ? { parameters } : {}),
        ...(requestBody === undefined
          ? {}
          : {
              requestBody: {
                required: requestBody.required,
                content: Object.fromEntries(
                  requestBody.contentTypes.map((type) => [
                    type,
                    { schema: requestBody.schemaName === undefined ? requestBody.schema : { $ref: `#/components/schemas/${requestBody.schemaName}` } },
                  ]),
                ),
              },
            }),
        responses: responses(endpoint),
      },
    };
  }

  const schemas: Readonly<Record<string, object>> = Object.fromEntries(
    CONTROL_PLANE_ENDPOINTS.flatMap(({ requestBody, response }) => [
      ...(requestBody?.schemaName === undefined ? [] : [[requestBody.schemaName, requestBody.schema] as const]),
      ...(response === undefined ? [] : [...Object.entries(response.definitions), [response.schemaName, response.schema] as const]),
    ]),
  );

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
    "- Every lifecycle transition of the control plane, a worker, the CLI and the workbench emits a schema-validated `FactoryEventEnvelope`.",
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

const AUTH_LABELS: Readonly<Record<EndpointSpec["auth"], string>> = {
  "worker-bearer": "worker",
  "tailscale-operator": "operator",
  "signed-webhook": "signature",
};

const authLabel = ({ auth, alsoFor }: EndpointSpec): string =>
  alsoFor === "anyone" ? "anyone" : `${AUTH_LABELS[auth]}${alsoFor === "workers" ? " or worker" : ""}`;

const WORKER_API_INTRO = `# Control plane API

> Generated by \`pnpm docs:sync\`. This is the overview. Request schemas, parameters, status codes and full descriptions are in [\`openapi.control-plane.json\`](openapi.control-plane.json), and a running control plane shows them with examples at \`/v1/docs\`.

## Ways to call it

- **HTTP**: the routes below. An error is \`{"error": "...", "code": "bad_request | unauthorized | not_found | conflict | payload_too_large | db_error | external_error"}\`.
- **CLI**: \`pnpm factorify cp list\` lists every use case, and \`pnpm factorify cp <id> --field value --json '{...}'\` calls one, such as \`cp schedules.get --scheduleId sch_123\`.
- **MCP**: \`POST /v1/mcp\` has a tool for each use case, such as \`schedules_get\`, with the same rules as its route.

## Who may call it

| Auth | Sends |
| --- | --- |
| worker | \`Authorization: Bearer <FACTORIFY_WORKER_TOKEN>\` |
| operator | \`Authorization: Bearer <FACTORIFY_OPERATOR_TOKEN>\`, or that token as the password in a browser. Not asked for on a loopback address when no token is set |
| signature | The signature of the webhook's own secret |

[Settings and access](SETTINGS.md) explains tokens and allowed hosts.

## How a worker uses it

You need this only to write a worker yourself; \`createWorker\` does it for you.

1. **Register** at the start with the workflows it has, each as \`name@version\`, and again only when a heartbeat answers 404. An \`instanceId\` that the process makes up, sent with every call of steps 1, 2, 3 and 10, keeps a second process from taking the same worker id: that one gets 409.
2. **Heartbeat** every 15 seconds.
3. **Claim** a run when there is room for it.
4. **Renew the lease** every 30 seconds, or every third of \`leaseTtlSec\` when that is less, until step 7, 8 or 9 is done. Stop at once when the answer says \`renewed: false\`. When it says \`cancelRequested: true\`, stop and give the run back.
5. **Open the run** with \`open-run\`, and call its workflow from the top. A step or a wait that is among the \`finished\` entries is not done again: its outcome is there.
6. **Carry out each step**: call \`start-step\`, do the work when that answers \`next: run\`, send the files it made, and call \`finish-step\` with the outcome, the cost and, for a judge, the score and blockers. Go on with the outcome that this answers. When a step is stopped before it ends, tell what it had cost with \`stop-step\`.
7. **Ask for each wait** with \`ask-wait\`: a review, a timer, a signal or a child run. Once the run does nothing but wait, let go of it with \`leave-run\`: it is claimed again when there is an answer. Do the same when \`finish-step\` answers \`next: retry\`, or when the next step needs another worker.
8. **Finish the run** with \`finish-run\` and what its workflow returned or failed with. The control plane decides whether it passed: it has not when its last judge turned the work down and nobody approved it since.
9. **Give the run back** with \`complete\` only when its workflow has not ended: the run is to be cancelled, or this worker cannot start it or go on with it. Say why, and \`retryable: true\` when another try may go better, as the run fails without it.
10. **Drain, then deregister** when stopping. The runs it still has go back on their queues.

Each call about a run names it and the \`attempt\`, which is the \`attempts\` of the claim. When no answer comes, send the call again. A 409 means that the worker no longer has the run: stop its work.

## Routes
`;

/** The routes by subject. Everything else about them is in the OpenAPI document. */
export const renderWorkerApiMarkdown = (): string => {
  const cell = (text: string) => text.replaceAll("|", "\\|");
  const tags = [...new Set(CONTROL_PLANE_ENDPOINTS.map(({ tag }) => tag))];
  const tables = tags.map((tag) =>
    [
      `### ${tag}`,
      "",
      "| Route | Auth | |",
      "| --- | --- | --- |",
      ...CONTROL_PLANE_ENDPOINTS.filter((endpoint) => endpoint.tag === tag).map(
        (endpoint) => `| \`${endpoint.method} ${endpoint.path}\` | ${authLabel(endpoint)} | ${cell(endpoint.summary.replace(/\.$/, ""))} |`,
      ),
      "",
    ].join("\n"),
  );
  return [WORKER_API_INTRO, ...tables].join("\n");
};

export const renderInteractiveDocsHtml = (): string => {
  const cards = CONTROL_PLANE_ENDPOINTS.map((ep) => {
    const schemaDetails = (kind: string, { schemaName, schema }: { readonly schemaName?: string; readonly schema?: object } = {}) =>
      schemaName ? `<details><summary>${kind} Schema: ${escapeHtml(schemaName)}</summary><pre class="code">${escapeHtml(JSON.stringify(schema, null, 2))}</pre></details>` : "";
    const badgeColor =
      ep.method === "GET"
        ? "color:#34d399;border-color:#065f46"
        : ep.method === "PUT"
          ? "color:#fbbf24;border-color:#78350f"
          : "color:#e4e4e7;border-color:#3f3f46";
    return `<section id="${escapeHtml(`${ep.method}-${ep.path}`)}" class="card">
      <div class="row">
        <span class="method" style="${badgeColor}">${ep.method}</span>
        <code class="path">${escapeHtml(ep.path)}</code>
        <span class="tag">${escapeHtml(ep.tag)}</span>
        <span class="auth">${escapeHtml(authLabel(ep))}</span>
      </div>
      <h3>${escapeHtml(ep.summary)}</h3>
      <p>${escapeHtml(ep.description)}</p>
      <div class="code-wrap"><button type="button" class="copy-curl" data-copy-curl="1">Copy</button><pre class="code">${escapeHtml(ep.curlExample)}</pre></div>
      ${schemaDetails("Request", ep.requestBody)}
      <div class="resp">Response (${ep.successStatus ?? 200})${ep.responseExample ? `: <code>${escapeHtml(ep.responseExample)}</code>` : ""}</div>
      ${schemaDetails("Response", ep.response)}
    </section>`;
  }).join("\n");

  const navLinks = CONTROL_PLANE_ENDPOINTS.map(
    (ep) =>
      `<a href="#${escapeHtml(`${ep.method}-${ep.path}`)}"><span class="m">${ep.method}</span> ${escapeHtml(ep.path)}</a>`,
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
        <div style="color:#71717a;font-size:12px">Single source of truth: packages/application/src/contracts.ts (${CONTROL_PLANE_ENDPOINTS.length} endpoints)</div>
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
