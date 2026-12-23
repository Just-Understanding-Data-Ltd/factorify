import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { controlPlaneCatalog, mcpToolName } from "@factorify/application/control-plane/catalog";
import { readJson, Refused, ScheduleCreated, testServers } from "./test-http";

const ListedTools = Schema.Struct({
  result: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        inputSchema: Schema.Struct({ type: Schema.Literal("object") }),
        outputSchema: Schema.optionalKey(Schema.Struct({ type: Schema.Literal("object"), required: Schema.optionalKey(Schema.Array(Schema.String)) })),
        annotations: Schema.Struct({ readOnlyHint: Schema.Boolean, destructiveHint: Schema.Boolean, idempotentHint: Schema.Boolean }),
      }),
    ),
  }),
});

/** The parts of a tool result these tests read: its one text block, error flag and HTTP status. */
const CalledTool = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Tuple([Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })]),
    structuredContent: Schema.optionalKey(Schema.Json),
    isError: Schema.Boolean,
    _meta: Schema.Struct({ httpStatus: Schema.Number }),
  }),
});

const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

/** One JSON-RPC request to the MCP endpoint, as an MCP client sends it. */
const rpc = (base: string, method: string, params: object, headers: Record<string, string> = {}) =>
  fetch(`${base}/v1/mcp`, {
    method: "POST",
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

/** A tool call as `{ status, text, isError }`, the shape an HTTP answer is compared in. */
const callTool = async (
  base: string,
  name: string,
  args: Record<string, string | ReadonlyArray<string>>,
  headers: Record<string, string> = {},
) => {
  const { result } = await readJson(rpc(base, "tools/call", { name, arguments: args }, headers), CalledTool);
  return { status: result._meta.httpStatus, text: result.content[0].text, isError: result.isError };
};

const httpAnswer = async (response: Promise<Response>) => {
  const answer = await response;
  return { status: answer.status, text: await answer.text(), isError: !answer.ok };
};

describe("control-plane MCP endpoint", () => {
  const { boot } = testServers();

  it("lists one tool per catalog entry, with hints from its effects", async () => {
    const { base } = await boot();
    const initialised = await rpc(base, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "control-plane-mcp-test", version: "0.0.0" },
    });
    expect(initialised.status).toBe(200);

    const { tools } = (await readJson(rpc(base, "tools/list", {}), ListedTools)).result;
    expect(tools.map((tool) => tool.name)).toEqual(controlPlaneCatalog.map((entry) => mcpToolName(entry.id)));
    for (const [index, entry] of controlPlaneCatalog.entries()) {
      expect(tools[index]?.annotations).toEqual({
        readOnlyHint: entry.effects.readOnly,
        destructiveHint: entry.effects.destructive,
        idempotentHint: entry.effects.idempotent,
      });
    }
  });

  it("declares what a tool answers, and sends that as data. A failure is text alone, as a client holds data to the declared shape", async () => {
    const { base } = await boot();
    const { tools } = (await readJson(rpc(base, "tools/list", {}), ListedTools)).result;
    const tool = (name: string) => tools.find((listed) => listed.name === name);
    expect(tool("comparisons_open")?.outputSchema?.required).toEqual(["ok", "comparisonId", "created"]);

    const call = async (name: string, args: object) => (await readJson(rpc(base, "tools/call", { name, arguments: args }), CalledTool)).result;
    const tally = await call("comparisons_tally", {});
    expect(tally).toMatchObject({ structuredContent: { contests: [] }, isError: false });
    const missing = await call("comparisons_get", { comparisonId: "missing" });
    expect(missing).toMatchObject({ isError: true, _meta: { httpStatus: 404 } });
    expect(missing).not.toHaveProperty("structuredContent");
  });

  it("answers a tool call with what the HTTP route answers", async () => {
    const { base } = await boot();
    const created = await callTool(base, "schedules_create", {
      name: "Nightly",
      factoryId: "example-editorial",
      cronExpr: "0 7 * * *",
    });
    expect(created).toMatchObject({ status: 201, isError: false });
    const scheduleId = Schema.decodeUnknownSync(Schema.fromJsonString(ScheduleCreated))(created.text).schedule.id;

    expect(await callTool(base, "schedules_get", { scheduleId })).toEqual(
      await httpAnswer(fetch(`${base}/v1/schedules/${scheduleId}`)),
    );
    expect(await callTool(base, "schedules_get", { scheduleId: "missing" })).toEqual(
      await httpAnswer(fetch(`${base}/v1/schedules/missing`)),
    );
    const refused = await callTool(base, "schedules_create", { name: "No cron", factoryId: "example-editorial" });
    expect(refused).toMatchObject({ status: 400, isError: true });
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Refused))(refused.text).code).toBe("bad_request");
  });

  it("answers 404 for a missing run and 400 for an invalid body, as HTTP does", async () => {
    const { base } = await boot();
    const message = { sessionId: "ses_1", stageId: "draft", role: "assistant", contentText: "Hello" };
    for (const [tool, path, valid] of [
      ["signals_send", "signals", { signalName: "go" }],
      ["transcripts_recordMessage", "messages", message],
    ] as const) {
      for (const [body, status] of [[valid, 404], [{}, 400]] as const) {
        const http = await httpAnswer(fetch(`${base}/v1/runs/missing/${path}`, { method: "POST", body: JSON.stringify(body) }));
        expect(http.status, tool).toBe(status);
        expect(await callTool(base, tool, { runId: "missing", ...body }), tool).toEqual(http);
      }
    }
  });

  it("refuses a worker tool without the bearer token exactly as HTTP does, and runs it with one", async () => {
    const { base } = await boot({ workerBearerToken: "secret-tok" });
    const worker = { workerId: "w-1", hostSlug: "studio", name: "Studio", capabilities: ["render"] };

    const refused = await callTool(base, "workers_register", worker);
    const httpRefused = await httpAnswer(fetch(`${base}/v1/workers/register`, { method: "POST", body: JSON.stringify(worker) }));
    expect(httpRefused.status).toBe(401);
    expect(refused).toEqual(httpRefused);
    expect(await callTool(base, "workers_register", worker, { Authorization: "Bearer wrong" })).toEqual(httpRefused);

    expect(await callTool(base, "workers_register", worker, { Authorization: "Bearer secret-tok" })).toMatchObject({
      status: 200,
      isError: false,
    });
  });

  it("keeps what broke on the server out of the answer and puts it in the log, over HTTP and MCP", async () => {
    const { srv, base, log } = await boot();
    const both = async () => [await httpAnswer(fetch(`${base}/v1/annotations`)), await callTool(base, "annotations_list", {})];
    srv.db.raw.exec("DROP TABLE annotations");
    for (const { status, text } of await both()) {
      expect(status).toBe(500);
      expect(text).toBe(JSON.stringify({ error: "Internal database error", code: "db_error" }));
    }
    expect(log.filter((line) => /^db_error: .*no such table: annotations/.test(line))).toHaveLength(2);

    const list = vi.spyOn(srv.annotations, "list");
    for (const [broken, why] of [[Effect.die(new Error("a bug")), "Error: a bug"], [Effect.interrupt, "Error: All fibers interrupted without error"]] as const) {
      list.mockReturnValue(broken);
      for (const { status, text } of await both()) {
        expect(status).toBe(500);
        expect(text).toBe(JSON.stringify({ error: "Internal server error" }));
      }
      expect(log.filter((line) => line === `Unhandled control-plane error: ${why}`)).toHaveLength(2);
    }
  });

  it("refuses a cross-site request, takes POST only and reports an unknown tool", async () => {
    const { base } = await boot();
    const crossSite = await rpc(base, "tools/list", {}, { "Sec-Fetch-Site": "cross-site" });
    expect(crossSite.status).toBe(401);
    expect(await readJson(Promise.resolve(crossSite), Refused)).toEqual({
      error: "Cross-site state-mutating request rejected",
      code: "unauthorized",
    });

    const opened = await fetch(`${base}/v1/mcp`, { headers: { Accept: "text/event-stream" } });
    expect(opened.status).toBe(405);

    expect(await callTool(base, "no_such_tool", {})).toEqual({
      status: 404,
      text: JSON.stringify({ error: "Unknown tool: no_such_tool", code: "not_found" }),
      isError: true,
    });
  });
});
