/** A T3 Code server and program for tests: as much of T3's sign-in and tools as the provider uses. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { ANSWER, answerByMessage, FORBIDDEN_SETTINGS, GIVEN_TOOL, type Scene, SOMETHING_BROKE, type StandIn } from "@factorify/provider-testing";
import { serve } from "@factorify/testing/testing";
import { Effect, Result, Schema } from "effect";
import { recordsOf } from "./server";
import { keepToken } from "./sign-in";

type Json = Schema.Json;
type Input = Schema.JsonObject;

export interface FakeItem {
  readonly type: string;
  readonly status?: string;
  readonly text?: string;
  readonly title?: string;
  /** The two parts of a command's text. Versions before 0.1.18 leave them out. */
  readonly commandInput?: string;
  readonly commandOutput?: string;
}
/** What a thread shows at each look at it. The last one stays. */
export interface FakeLook {
  readonly status: string;
  readonly items?: ReadonlyArray<FakeItem>;
  readonly pendingRequests?: number;
}

const said = (text: string, status = "completed"): FakeItem => ({ type: "assistant_message", text, status });
const thought: FakeItem = { type: "reasoning", text: "Thinking it over", status: "completed" };
const broke = (text: string): FakeLook => ({ status: "failed", items: [{ type: "error", text, status: "failed" }] });

export const LOOKS: Readonly<Record<Scene, ReadonlyArray<FakeLook>>> = {
  answers: [
    { status: "running", items: [thought, { type: "command_execution", title: "Command", text: "$ ls", status: "running" }] },
    { status: "running", items: [thought, { type: "command_execution", title: "Command", text: "$ ls\nnotes.md", status: "completed" }, said("Hello ", "running")] },
    { status: "completed", items: [thought, { type: "command_execution", title: "Command", text: "$ ls\nnotes.md", status: "completed" }, said(ANSWER)] },
  ],
  "answers among garbage": [{ status: "completed", items: [{ type: "of_a_newer_version" }, { type: "dynamic_tool", text: "{", status: "waiting" }, said(ANSWER), { type: "checkpoint" }] }],
  fails: [broke(SOMETHING_BROKE)],
  "is rate limited": [broke("You've hit your usage limit")],
  "is signed out": [],
  "says nothing": [{ status: "completed" }],
  hangs: [{ status: "running", items: [thought] }],
  // What it says depends on the message: see `begin`.
  "uses a tool": [],
};

export interface FakeT3Options {
  readonly looks?: ReadonlyArray<FakeLook>;
  /** What Factorify kept of an earlier sign-in: a token T3 accepts, one it has forgotten, or none. */
  readonly token?: "good" | "forgotten" | "none";
  /** Tools that fail with this message. */
  readonly refusals?: Readonly<Record<string, string>>;
  /** Goes on when it is asked to stop. */
  readonly stubborn?: boolean;
}

export interface FakeT3 extends StandIn {
  readonly home: string;
  /** The tools called, with their input. */
  readonly calls: (tool: string) => ReadonlyArray<Input>;
  readonly projects: () => ReadonlyMap<string, string>;
  /** What T3's own program was started with; empty when it never was. */
  readonly pairing: () => string;
  readonly requests: () => ReadonlyArray<{ readonly path: string; readonly headers: IncomingHttpHeaders }>;
}

const MODELS = [
  {
    providerInstanceId: "codex",
    displayName: "Codex",
    models: [
      {
        id: "model-a",
        label: "Model A",
        options: [
          { id: "reasoningEffort", values: ["low", "high"], default: "high" },
          { id: "fastMode", values: [false, true], default: false },
          ...FORBIDDEN_SETTINGS.map(({ id }) => ({ id, values: ["ask", "full"] })),
        ],
      },
    ],
  },
  { providerInstanceId: "claude", displayName: null, models: [{ id: "model-b", options: [{ id: "effort", values: ["medium", "max"] }, { id: "contextWindow", values: ["200k", "1m"], default: "200k" }] }] },
];

const atLeast = (minimum: number) => Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(minimum)));
const optional = Schema.optionalKey;
const RUN = { threadId: Schema.String, runId: Schema.String };
const ModelSelection = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean]))),
});

/** The most characters of a message. */
const Text = Schema.String.pipe(Schema.check(Schema.isMaxLength(120_000)));
/** What T3 0.1.16 takes, from the rules it publishes for the tools Factorify calls. It refuses anything else. */
const INPUTS: Readonly<Record<string, Schema.Codec<object, Json>>> = {
  orchestrator_capabilities: Schema.Struct({ search: optional(Schema.String) }),
  t3_project_create: Schema.Struct({ title: Schema.String, workspaceRoot: Schema.String }),
  t3_project_list: Schema.Struct({ cursor: atLeast(0), limit: atLeast(1) }),
  t3_project_delete: Schema.Struct({ projectId: Schema.String, force: Schema.Boolean }),
  t3_thread_launch: Schema.Struct({
    projectId: Schema.String,
    title: Schema.String,
    runtimeMode: Schema.Literals(["approval-required", "auto-accept-edits", "auto", "full-access"]),
    interactionMode: Schema.Literals(["default", "plan"]),
    workspaceStrategy: Schema.Struct({ type: Schema.Literal("root") }),
    modelSelection: optional(ModelSelection),
    message: Text,
    clientRequestId: Schema.String,
  }),
  // From the rules of 0.1.17.
  t3_thread_configure: Schema.Struct({ threadId: Schema.String, modelSelection: ModelSelection }),
  t3_thread_send: Schema.Struct({ threadId: Schema.String, message: Text, clientRequestId: Schema.String }),
  t3_thread_wait: Schema.Struct({ ...RUN, timeoutMs: Schema.Number, untilDelegatedWorkSettled: Schema.Boolean }),
  t3_thread_read: Schema.Struct({
    threadId: Schema.String,
    view: Schema.Literals(["messages", "activity"]),
    itemId: optional(Schema.String),
    textOffset: optional(atLeast(0)),
    afterPosition: optional(atLeast(-1)),
    limit: optional(atLeast(1)),
    runLimit: atLeast(1),
    maxCharsPerItem: atLeast(1),
  }),
  t3_thread_interrupt: Schema.Struct({ threadId: Schema.String, stop: Schema.Boolean, reason: Schema.String, clientRequestId: Schema.String }),
  t3_thread_force_stop: Schema.Struct(RUN),
};
/** What T3 says of a call that breaks its rules. */
const misfit = (tool: string, input: Input): string | undefined => {
  const rules = INPUTS[tool];
  if (rules === undefined) return `Tool '${tool}' not found`;
  const checked = Schema.decodeUnknownResult(rules, { onExcessProperty: "error" })(input);
  return Result.isFailure(checked) ? `Invalid parameters for tool '${tool}': ${checked.failure.message}` : undefined;
};

const decodeBody = Schema.decodeSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));
const Decision = Schema.Struct({
  authorization: Schema.Struct({ client_id: Schema.String, redirect_uri: Schema.String, code_challenge: Schema.String, code_challenge_method: Schema.Literal("S256"), state: Schema.String }),
  decision: Schema.TaggedStruct("pairing-code", { access: Schema.String, code: Schema.String }),
});
const decodeDecision = Schema.decodeSync(Schema.fromJsonString(Decision));
const text = (value: Json | undefined): string => (typeof value === "string" ? value : "");
const whole = (value: Json | undefined): number => (typeof value === "number" ? value : 0);
const PAIRING_CODE = "PAIR-1234";
const GOOD_TOKEN = "a-token-from-before";

/** An item of a run in a thread. */
interface Held extends FakeItem {
  readonly runId: string;
}
/** What is in a thread that was there before the test. */
const OLD: ReadonlyArray<Held> = [{ type: "user_message", text: "An earlier question" }, said("An earlier answer")].map((item) => ({ ...item, runId: "run-0" }));

export const fakeT3 = (scene: Scene, dir: string, { looks: planned = LOOKS[scene], token = "good", refusals = {}, stubborn = false }: FakeT3Options = {}): Effect.Effect<FakeT3> => Effect.gen(function* () {
  const home = join(dir, "t3-home");
  const program = join(dir, "t3");
  const log = join(dir, "pairing");
  mkdirSync(join(home, "userdata"), { recursive: true });
  writeFileSync(program, `#!/bin/sh\necho "$@" >> '${log}'\nenv >> '${log}'\necho '{"credential":"${PAIRING_CODE}"}'\n`, { mode: 0o755 });

  let seen = "";
  let starts = 0;
  let looks = planned;
  let looked = 0;
  let run: { readonly threadId: string; readonly runId: string; status: string } | undefined;
  /** What the runs before this one left in its thread. */
  let before: ReadonlyArray<Held> = [];
  const tokens = new Set(token === "good" && scene !== "is signed out" ? [GOOD_TOKEN] : []);
  const codes = new Set([PAIRING_CODE]);
  const grants = new Map<string, typeof Decision.Type.authorization>();
  const projects = new Map<string, string>();
  const calls: Array<{ readonly tool: string; readonly input: Input }> = [];
  const requests: Array<{ readonly path: string; readonly headers: IncomingHttpHeaders }> = [];

  const isOver = () => run === undefined || !["running", "waiting"].includes(run.status);
  const look = (): FakeLook => looks[Math.min(looked, looks.length) - 1] ?? { status: "running" };
  const itemsIn = (threadId: string): ReadonlyArray<Held> => {
    if (run?.threadId !== threadId) return threadId === "thread-1" ? [] : OLD;
    const { runId } = run;
    return [...before, ...[{ type: "user_message", text: "The prompt" }, ...(look().items ?? [])].map((item) => ({ ...item, runId }))];
  };
  const begin = (threadId: string, held: ReadonlyArray<Held>, message: string) => {
    before = held;
    looked = 0;
    if (scene === "uses a tool") looks = [{ status: "running", items: [thought] }, { status: "completed", items: [thought, said(answerByMessage(message, GIVEN_TOOL))] }];
    run = { threadId, runId: `run-${Number(held.at(-1)?.runId.slice("run-".length) ?? 0) + 1}`, status: "running" };
    return { threadId, runId: run.runId, status: "preparing" };
  };

  const TOOLS: Readonly<Record<string, (input: Input) => Json>> = {
    orchestrator_capabilities: ({ search }) => ({
      providers: MODELS.map((provider) => ({ ...provider, models: provider.models.filter(({ id }) => search === undefined || id.includes(text(search))) })),
    }),
    t3_project_create: ({ workspaceRoot }) => {
      const id = `project-${projects.size + 1}`;
      projects.set(id, text(workspaceRoot));
      return { id, workspaceRoot: text(workspaceRoot), title: "Run" };
    },
    // One on each page.
    t3_project_list: ({ cursor }) => ({
      projects: [...projects].map(([id, workspaceRoot]) => ({ id, workspaceRoot })).slice(whole(cursor), whole(cursor) + 1),
      nextCursor: whole(cursor) + 1 < projects.size ? whole(cursor) + 1 : null,
    }),
    t3_project_delete: ({ projectId }) => ({ deleted: projects.delete(text(projectId)) }),
    t3_thread_launch: ({ message }) => begin("thread-1", [], text(message)),
    t3_thread_configure: () => ({}),
    t3_thread_send: ({ threadId, message }) => begin(text(threadId), itemsIn(text(threadId)), text(message)),
    t3_thread_wait: ({ runId }) => {
      looked += 1;
      if (run && !isOver()) run.status = look().status;
      return { threadId: run?.threadId ?? "", runId: text(runId), status: run?.status ?? "idle", timedOut: !isOver() };
    },
    t3_thread_read: ({ threadId, afterPosition, itemId, textOffset, maxCharsPerItem }) => {
      const items = itemsIn(text(threadId))
        .map((item, position) => {
          const all = item.text ?? null;
          const [start, end] = [whole(textOffset), whole(textOffset) + whole(maxCharsPerItem)];
          return {
            position,
            itemId: `item-${position}`,
            runId: item.runId,
            type: item.type,
            status: item.status ?? "completed",
            title: item.title ?? null,
            text: all?.slice(start, end) ?? null,
            ...(item.commandInput === undefined ? {} : { commandInput: item.commandInput }),
            ...(item.commandOutput === undefined ? {} : { commandOutput: item.commandOutput }),
            textTruncated: all !== null && all.length > end,
            ...(all !== null && all.length > end ? { nextTextOffset: end } : {}),
          };
        })
        .filter((item) => (itemId === undefined ? afterPosition === undefined || item.position > whole(afterPosition) : item.itemId === itemId));
      const page = afterPosition === undefined ? items.slice(-1) : items.slice(0, 2);
      return { thread: { status: "running", pendingRequestCount: look().pendingRequests ?? 0 }, items: page, nextPosition: page.at(-1)?.position ?? null, hasMore: page.length < items.length && afterPosition !== undefined };
    },
    t3_thread_interrupt: () => {
      if (run && !stubborn) run.status = "interrupted";
      return { status: "interrupt_requested" };
    },
    t3_thread_force_stop: () => {
      if (run) run.status = "interrupted";
      return {};
    },
  };

  const useTool = (params: Json | undefined): Json => {
    const { name, arguments: input } = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, arguments: Schema.Record(Schema.String, Schema.Json) }))(params);
    calls.push({ tool: name, input });
    const taken = name === "t3_project_create" && [...projects.values()].includes(text(input["workspaceRoot"])) ? `Workspace already belongs to project` : undefined;
    const refusal = misfit(name, input) ?? refusals[name] ?? taken;
    if (refusal !== undefined) return { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "invalid_request", message: refusal }) }] };
    const answer = TOOLS[name]?.(input) ?? null;
    // T3 gives data both ways. An older client reads the text.
    return scene === "answers among garbage" ? { content: [{ type: "text", text: JSON.stringify(answer) }] } : { structuredContent: answer, content: [{ type: "text", text: "see the data" }] };
  };

  /** Status, body and headers of an answer. */
  const answer = (path: string, body: string, headers: IncomingHttpHeaders): readonly [number, string, Readonly<Record<string, string>>?] => {
    if (path === "/oauth/mcp/register") return [201, JSON.stringify({ client_id: "client-1" })];
    if (path === "/oauth/mcp/decision") {
      const { authorization, decision } = decodeDecision(body);
      const to = new URL(authorization.redirect_uri);
      to.searchParams.set("state", authorization.state);
      if (codes.delete(decision.code)) {
        grants.set("grant-1", authorization);
        to.searchParams.set("code", "grant-1");
      } else to.searchParams.set("error", "access_denied");
      return [200, JSON.stringify({ redirectTo: to.href })];
    }
    if (path === "/oauth/mcp/token") {
      const form = new URLSearchParams(body);
      const grant = grants.get(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (grant?.code_challenge !== challenge || grant.client_id !== form.get("client_id") || grant.redirect_uri !== form.get("redirect_uri")) return [400, "{}"];
      if (scene !== "is signed out") tokens.add("a-new-token");
      return [200, JSON.stringify({ access_token: "a-new-token", token_type: "Bearer", expires_in: 2_592_000, scope: "mcp" })];
    }
    if (!tokens.has(headers.authorization?.replace("Bearer ", "") ?? "")) return [401, JSON.stringify({ error: "invalid_token" })];
    if (body === "") return [204, ""];
    const { id, method, params } = decodeBody(body);
    if (id === undefined) return [202, ""];
    const isFirst = method === "initialize";
    if (isFirst) starts += 1;
    if (!isFirst && headers["mcp-session-id"] !== "session-1") return [404, ""];
    const reply = JSON.stringify({ jsonrpc: "2.0", id, result: isFirst ? { protocolVersion: "2025-06-18", capabilities: {} } : useTool(params) });
    const streamed = `: ping\n\nevent: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: {"half\n\nevent: message\ndata: ${reply}\n\n`;
    return [200, scene === "answers among garbage" ? streamed : reply, { "mcp-session-id": "session-1" }];
  };

  const origin = yield* Effect.promise(() => serve((request, response) => {
    const path = request.url ?? "";
    requests.push({ path, headers: request.headers });
    let body = "";
    request.on("data", (part) => (body += String(part)));
    request.on("end", () => {
      seen += `${path} ${JSON.stringify(request.headers)}\n${body}\n`;
      const [status, reply, headers = {}] = answer(path, body, request.headers);
      response.writeHead(status, { "content-type": "application/json", ...headers }).end(reply);
    });
  }));
  writeFileSync(join(home, "userdata", "server-runtime.json"), JSON.stringify({ version: 1, pid: 1, port: 1, origin, startedAt: "now" }));
  const pairing = () => (existsSync(log) ? readFileSync(log, "utf8") : "");

  return {
    home,
    setup: { homePath: home, binaryPath: program },
    seen: () => seen + pairing(),
    starts: () => starts,
    isRunning: () => !isOver(),
    prepare: (instance) => {
      if (token !== "none") keepToken(recordsOf(instance), token === "good" ? GOOD_TOKEN : "a-forgotten-token", Date.now() + 86_400_000);
    },
    calls: (tool) => calls.filter((call) => call.tool === tool).map(({ input }) => input),
    projects: () => projects,
    pairing,
    requests: () => requests,
  };
});
