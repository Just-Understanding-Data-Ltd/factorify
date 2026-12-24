import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { controlPlaneCatalog, findCatalogEntry } from "./contracts";
import { decodeMcpArguments, deriveControlPlaneMcpTools, mcpToolName } from "./mcp";

const entry = (id: string) => {
  const found = findCatalogEntry(id);
  if (!found) throw new Error(`no catalog entry ${id}`);
  return found;
};

describe("MCP tools derived from the catalog", () => {
  const tools = deriveControlPlaneMcpTools();

  it("names one tool per use case, uniquely, with an object input schema", () => {
    expect(tools.map((tool) => tool.useCaseId)).toEqual(controlPlaneCatalog.map((item) => item.id));
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
    expect(tools.every((tool) => tool.inputSchema.type === "object" && /^[a-z0-9_-]+$/i.test(tool.name))).toBe(true);
    expect(mcpToolName("run-telemetry.list")).toBe("run-telemetry_list");
  });

  it("describes the input fields, required ones and the route, and marks reads and deletes", () => {
    const register = tools.find((tool) => tool.useCaseId === "workers.register");
    expect(register).toMatchObject({
      name: "workers_register",
      title: "POST /v1/workers/register",
      inputSchema: { type: "object", required: ["workerId", "hostSlug", "name", "capabilities"] },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    });
    expect(register?.description).toContain("worker Bearer token");
    expect(register?.description).toContain("only when a heartbeat answers 404");
    expect(tools.find((tool) => tool.useCaseId === "workers.list")?.description).toContain("Workers may call it too");
    expect(tools.find((tool) => tool.useCaseId === "admin.health")?.description).toContain("Over HTTP anyone may call it, without a token.");
    expect(tools.find((tool) => tool.useCaseId === "queues.push")?.description).toContain("Can start work that costs money.");
    expect(register?.description).not.toContain("costs money");
    for (const tool of tools) {
      const method = entry(tool.useCaseId).http.method;
      if (method === "GET") expect(tool.annotations.readOnlyHint).toBe(true);
      if (method === "DELETE") expect(tool.annotations.destructiveHint).toBe(true);
    }
  });

  it("says of an answer that has two forms which two they are", () => {
    expect(tools.find((tool) => tool.useCaseId === "runs.listSpans")?.outputSchema).toMatchObject({
      type: "object",
      anyOf: [{ type: "object", required: ["runId", "spans"] }, { $ref: "#/$defs/OtlpExport" }],
      $defs: { OtlpExport: { type: "object", required: ["resourceSpans"] } },
    });
  });

  it.effect("reads null for an absent optional field and refuses a missing required one", () => Effect.gen(function* () {
    const register = entry("workers.register");
    const base = { workerId: "w-1", hostSlug: "studio", name: "Studio", capabilities: ["render"] };
    expect(yield* decodeMcpArguments(register, { ...base, maxConcurrency: null, version: null })).toEqual(base);
    expect(yield* decodeMcpArguments(register, { ...base, maxConcurrency: 2 })).toEqual({
      ...base,
      maxConcurrency: 2,
    });
    const refused = yield* Effect.result(decodeMcpArguments(register, { workerId: "w-1" }));
    expect(Result.isFailure(refused) && refused.failure.code).toBe("bad_request");
    expect(Result.isFailure(refused) && refused.failure.message.startsWith("workers.register: ")).toBe(true);
  }));

  it.effect("refuses a non-finite number as bad_request, as the HTTP route does, for every numeric field", () => Effect.gen(function* () {
    const codeOf = (id: string, args: Parameters<typeof decodeMcpArguments>[1]) => Effect.gen(function* () {
      const out = yield* Effect.result(decodeMcpArguments(entry(id), args));
      return Result.isFailure(out) ? out.failure.code : "accepted";
    });
    for (const value of ["NaN", "Infinity", "-Infinity"]) {
      expect(yield* codeOf("queues.create", { id: "q", maxConcurrency: value }), value).toBe("bad_request");
      expect(yield* codeOf("queues.create", { id: "q", spendCapMillicents: value }), value).toBe("bad_request");
      expect(
        yield* codeOf("workers.complete", { workerId: "w", runId: "r", attempt: 1, stageId: "s", ok: false, durationMs: 1, costMillicents: value }),
        value,
      ).toBe("bad_request");
    }
    expect(yield* codeOf("queues.create", { id: "q", maxConcurrency: 3, spendCapMillicents: 100 })).toBe("accepted");
    expect(
      yield* codeOf("workers.complete", { workerId: "w", runId: "r", attempt: 1, stageId: "s", ok: false, durationMs: 1, costMillicents: 5 }),
    ).toBe("accepted");
  }));
});
