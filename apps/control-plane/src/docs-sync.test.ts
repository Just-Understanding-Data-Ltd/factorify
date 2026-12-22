import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { controlPlaneCatalog } from "@tx-agent-kit/application/control-plane/catalog";
import { CONTROL_PLANE_ENDPOINTS, buildOpenApiSpec, renderInstrumentationMarkdown, renderWorkerApiMarkdown } from "./api-docs";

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
    for (const required of ["signalName", "workerId", "attempt"]) {
      expect(spec.components.schemas["AwaitWorkflowSignalInput"]).toHaveProperty("required", expect.arrayContaining([required]));
    }
    expect(spec.components.schemas["AwaitWorkflowSignalInput"]).not.toHaveProperty("properties.runId");
  });

  // The server gained terminated and timed_out; the workbench's copy did not, so its status filter
  // could not find those runs. The browser bundle cannot import the domain, so compare the lists.
  it("the workbench knows every status the control plane writes to a run", () => {
    const statusesIn = (path: string) => {
      const source = readFileSync(resolve(repoRoot, path), "utf8");
      const list = /export const RUN_STATUSES = \[([^\]]*)\]/.exec(source)?.[1] ?? "";
      return [...list.matchAll(/"([a-z_-]+)"/g)].map((m) => m[1]).sort();
    };
    const server = statusesIn("packages/domains/factory-runs/src/run-state-machine.ts");
    expect(server.length).toBeGreaterThan(8);
    expect(statusesIn("apps/workbench/src/domain/run-status.ts")).toEqual(server);
  });

  // The workbench listened for 'annotation.recorded' while the bus sends 'annotation.created',
  // so a verdict never refreshed other open tabs; run.created and queue.status were never heard.
  it("the workbench listens for every event the control plane broadcasts", () => {
    // The routes and the application use cases they serve both broadcast on the bus.
    const sourceDirs = [import.meta.dirname, resolve(repoRoot, "packages/application/src/control-plane")];
    const emitted = new Set<string>();
    for (const dir of sourceDirs) {
      for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
        if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
        for (const m of readFileSync(resolve(dir, file), "utf8").matchAll(/bus\.emit\("([a-z_.-]+)"/g)) {
          if (m[1]) emitted.add(m[1]);
        }
      }
    }
    expect(emitted.size).toBeGreaterThan(10);
    const workbench = readFileSync(resolve(repoRoot, "apps/workbench/src/domain/live-events.ts"), "utf8");
    const missing = [...emitted].filter((name) => !workbench.includes(`"${name}"`)).sort();
    expect(missing).toEqual([]);
  });
});
