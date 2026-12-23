import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { controlPlaneCatalog } from "@factorify/application/control-plane/catalog";
import { CONTROL_PLANE_ENDPOINTS, buildOpenApiSpec, renderInstrumentationMarkdown, renderWorkerApiMarkdown } from "./api-docs";
import { renderInvariantDocs } from "./invariant-docs";
import { RESPONSE_EXAMPLES } from "./api-docs-responses";

describe("Control Plane, Worker API & Instrumentation Docs Auto-Sync Guard", () => {
  const repoRoot = resolve(import.meta.dirname, "../../..");

  it("keeps docs/WORKER-API.md 100% in sync with schemas.ts", () => {
    expect(readFileSync(resolve(repoRoot, "docs/WORKER-API.md"), "utf8")).toBe(renderWorkerApiMarkdown());
  });

  it("keeps docs/INSTRUMENTATION.md 100% in sync with FactoryEventEnvelopeSchema", () => {
    expect(readFileSync(resolve(repoRoot, "docs/INSTRUMENTATION.md"), "utf8")).toBe(
      renderInstrumentationMarkdown(),
    );
  });

  it("keeps docs/openapi.control-plane.json 100% in sync with buildOpenApiSpec()", () => {
    expect(readFileSync(resolve(repoRoot, "docs/openapi.control-plane.json"), "utf8")).toBe(
      `${JSON.stringify(buildOpenApiSpec(), null, 2)}\n`,
    );
  });

  it("keeps the pages of docs/tx in sync with the rules in docs/tx/design/*.yml", () => {
    for (const [path, page] of renderInvariantDocs(resolve(repoRoot, "docs/tx"))) expect(readFileSync(path, "utf8"), path).toBe(page);
  });

  it("documents every catalog route once with its success status, and the transport's own routes", () => {
    const documented = new Map(CONTROL_PLANE_ENDPOINTS.map((e) => [`${e.method} ${e.path}`, e.successStatus ?? 200]));
    expect(documented.size).toBe(CONTROL_PLANE_ENDPOINTS.length);
    const served = new Map(
      controlPlaneCatalog.map((entry) => [
        `${entry.http.method} ${entry.http.path.replaceAll(/:([A-Za-z]+)/g, "{$1}")}`,
        entry.http.successStatus ?? 200,
      ]),
    );
    expect([...served].filter(([route, status]) => documented.get(route) !== status)).toEqual([]);
    // Served by the transport, so in no use case: every documented route outside the catalog is one of these.
    expect([...documented.keys()].filter((route) => !served.has(route)).sort()).toEqual([
      "GET /v1/artifacts/{runId}/{filename}",
      "GET /v1/comparisons/{comparisonId}/files/{side}/{n}",
      "GET /v1/docs",
      "GET /v1/docs/worker-api.md",
      "GET /v1/events",
      "GET /v1/openapi.json",
      "GET /v1/workers/{workerId}/runs/{runId}/published-file",
      "POST /v1/mcp",
      "POST /v1/runs/{runId}/attachments",
      "PUT /v1/workers/{workerId}/runs/{runId}/files/{name}",
    ]);
  });

  it("points every OpenAPI $ref at a schema that exists, and keeps path parameters out of request bodies", () => {
    const spec = buildOpenApiSpec();
    const refs = [...JSON.stringify(spec).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(30);
    expect(refs.filter((name) => name === undefined || !(name in spec.components.schemas))).toEqual([]);
    expect(spec.components.schemas["WorkersCompleteInput"]).toHaveProperty("required", expect.arrayContaining(["runId", "attempt", "stageId"]));
    expect(spec.components.schemas["WorkersCompleteInput"]).not.toHaveProperty("properties.workerId");
  });

  it("documents each operation as its contract has it: who may call it, and what each query field does", () => {
    const endpoint = (route: string) => CONTROL_PLANE_ENDPOINTS.find(({ method, path }) => `${method} ${path}` === route);
    for (const { id, http, auth, alsoFor } of controlPlaneCatalog) {
      expect(endpoint(`${http.method} ${http.path.replaceAll(/:([A-Za-z]+)/g, "{$1}")}`), id).toMatchObject({ auth, ...(alsoFor && { alsoFor }) });
    }
    const undescribed = CONTROL_PLANE_ENDPOINTS.flatMap(({ path, queryParams = [] }) =>
      queryParams.filter(({ description }) => description === "").map(({ name }) => `${path} ${name}`),
    );
    expect(undescribed).toEqual([]);
    expect(endpoint("POST /v1/queues/{queueId}/push-csv")).toMatchObject({
      requestBody: { contentTypes: ["text/csv"] },
      queryParams: [{ name: "factoryId" }, { name: "armId" }],
    });
  });

  it("shows the answer that a contract declares, with every status that sends it", () => {
    const spec = buildOpenApiSpec();
    const answer = { content: { "application/json": { schema: { $ref: "#/components/schemas/ComparisonsOpenOutput" } } } };
    expect(spec.paths["/v1/comparisons"]).toMatchObject({ post: { responses: { 200: answer, 201: answer } } });
    expect(spec.paths["/v1/comparisons"]).not.toHaveProperty("post.responses.409.content");
    expect(spec.components.schemas["ComparisonsOpenOutput"]).toHaveProperty("required", ["ok", "comparisonId", "created"]);
  });

  it("gives a response example only for operations that do not declare their answer", () => {
    const ids = new Set(controlPlaneCatalog.filter(({ output }) => output === undefined).map(({ id }) => id));
    expect(Object.keys(RESPONSE_EXAMPLES).filter((id) => !ids.has(id))).toEqual([]);
  });
});
