import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import { ANSWER, describeProvider, failureOf, GIVEN_TOOL, limitsOf, type RequestChanges, tryTurn, turnRequest } from "@factorify/provider-testing";
import type { LineEvents } from "@factorify/provider-core";
import { Effect, Fiber, Result, Schema } from "effect";
import type { CodexErrorInfo } from "./generated/v2/CodexErrorInfo";
import { modelSettings } from "./home";
import { makeTurnReader } from "./events";
import { codexProvider } from "./index";
import { type CodexPlan, USED_BEFORE } from "./fake-app-server/plan";
import { ANSWERING, calling, codexStandIn, command, completed, errorOf, limitsAnswer, message, resultOf, started, tokens, tokensSoFar, usedOf } from "./testing";

describeProvider(codexProvider, codexStandIn(), (id, value) => `"${id === "reasoning_effort" ? "effort" : "serviceTier"}":"${String(value)}"`);

const attempt = (plan: Partial<CodexPlan> = {}, changes?: RequestChanges) => tryTurn(codexProvider, codexStandIn(plan), "answers", changes);
const failureWith = (plan: Partial<CodexPlan>, changes?: RequestChanges) => Effect.map(Effect.flatMap(attempt(plan, changes), ({ run }) => run()), failureOf);
/** The lines the fake was sent, without the one it was started with. */
const requests = (seen: string) => seen.split("\n").slice(1, -1);
const eventsOf = (notices: CodexPlan["notices"], changes?: RequestChanges) => Effect.gen(function* () {
  const trial = yield* attempt({ notices }, changes);
  yield* trial.run();
  return trial.outputs.flatMap(({ events }) => events);
});
const inHome = (home: string, file: string) => join(home, ".codex", file);

describe("Codex's conversation", { timeout: 30_000 }, () => {
  it.live("is read-only and asks for no approval, whether it is new, carried on or forked, on the chosen model", () => Effect.gen(function* () {
    for (const [conversation, method] of [
      [undefined, "thread/start"],
      [{ nativeSessionId: "th_1" }, "thread/resume"],
      [{ nativeSessionId: "th_1", fork: true }, "thread/fork"],
    ] as const) {
      const trial = yield* attempt({}, { model: "codex:gpt-5.5", conversation });
      const { nativeSessionId } = Result.getOrThrow(yield* trial.run());
      const [greeting, ready, opening, prompt] = requests(trial.seen());
      expect(greeting).toContain('"method":"initialize"');
      expect(ready).toBe('{"method":"initialized"}');
      expect(opening).toContain(`"method":"${method}"`);
      for (const field of ['"sandbox":"read-only"', '"approvalPolicy":"never"', '"model":"gpt-5.5"', `"cwd":"${trial.workspacePath}"`]) expect(opening).toContain(field);
      expect(opening?.includes('"threadId":"th_1"')).toBe(conversation !== undefined);
      expect(prompt).toContain('"method":"turn/start"');
      expect(nativeSessionId).toBe(method === "thread/resume" ? "th_1" : "conv-new");
    }
  }));

  // @spec INV-WF-057
  it.live("is lent the turn's tools and nothing more, without their token in an argument", () => Effect.gen(function* () {
    const call = () => Effect.succeed({ text: "It costs 12 euros", isError: false });
    const tool = { ...GIVEN_TOOL, description: "The price of a product", inputSchema: { type: "object" }, call };
    const decodeStart = Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ args: Schema.Array(Schema.String) })));
    const settingsOf = (seen: string) => Effect.map(decodeStart(seen.split("\n")[0] ?? ""), ({ args }) => args.filter((arg) => arg.startsWith("mcp_servers")));
    for (const conversation of [undefined, { nativeSessionId: "th_1" }]) {
      const trial = yield* tryTurn(codexProvider, codexStandIn(), "uses a tool", { conversation, tools: [tool] });
      expect(yield* trial.run()).toMatchObject({ _tag: "Success", success: { text: "It costs 12 euros" } });
      expect((yield* settingsOf(trial.seen())).map((setting) => setting.replace(/:\d+\//, ":PORT/"))).toEqual([
        'mcp_servers.factorify.url="http://127.0.0.1:PORT/mcp"',
        'mcp_servers.factorify.bearer_token_env_var="FACTORIFY_TOOLS_TOKEN"',
        'mcp_servers.factorify.enabled_tools=["look_up_price"]',
        'mcp_servers.factorify.default_tools_approval_mode="approve"',
        "mcp_servers.factorify.required=true",
        "mcp_servers.factorify.tool_timeout_sec=86400",
      ]);
    }
    const without = yield* attempt();
    yield* without.run();
    expect(yield* settingsOf(without.seen())).toEqual([]);
  }));

  it.live("does not begin when Codex says it is not read-only", () => Effect.gen(function* () {
    const trial = yield* attempt({ sandbox: { type: "dangerFullAccess" } });
    expect(failureOf(yield* trial.run())).toMatchObject({ reason: "failed" });
    expect(trial.seen()).not.toContain("Say hello");
  }));

  it.live("refuses all that Codex asks for, and goes on", () => Effect.gen(function* () {
    const asks = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "item/tool/call", "mcpServer/elicitation/request"];
    const trial = yield* attempt({ asks });
    expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
    const answers = requests(trial.seen()).filter((line) => line.includes('"id":"ask-'));
    expect(answers).toHaveLength(asks.length);
    expect(answers.every((line) => line.includes('"error"') && !line.includes('"result"'))).toBe(true);
  }));

  it.live("takes a prompt that looks like a flag, or is longer than an argument may be", () => Effect.gen(function* () {
    const prompt = `--- A list ${"x".repeat(1 << 21)}`;
    const trial = yield* attempt({}, { prompt });
    expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
    const [start = "", ...sent] = trial.seen().split("\n");
    expect(start).not.toContain("--- A list");
    expect(sent.some((line) => line.includes(JSON.stringify(prompt)))).toBe(true);
  }));

  it.live("asks Codex to stop when it is interrupted, so that it ends its own commands", () => Effect.gen(function* () {
    const trial = yield* tryTurn(codexProvider, codexStandIn(), "hangs");
    const running = yield* Effect.forkChild(trial.turn, { startImmediately: true });
    yield* Effect.promise(() => vi.waitFor(() => expect(trial.outputs.some(({ assistantDelta }) => assistantDelta !== undefined)).toBe(true), { timeout: 15_000 }));
    yield* Fiber.interrupt(running);
    expect(trial.seen()).toContain('"method":"turn/interrupt","params":{"threadId":"conv-new","turnId":"turn-now"}');
    yield* Effect.promise(() => vi.waitFor(() => expect(trial.isRunning()).toBe(false), { timeout: 500 }));
  }));

  it.live("is ended all the same when Codex does not stop", () => Effect.gen(function* () {
    const trial = yield* attempt({ ends: "never", litters: true });
    const running = yield* Effect.forkChild(trial.turn, { startImmediately: true });
    yield* Effect.promise(() => vi.waitFor(() => expect(trial.outputs.some(({ finalAssistantText }) => finalAssistantText !== undefined)).toBe(true), { timeout: 15_000 }));
    yield* Fiber.interrupt(running);
    yield* Effect.promise(() => vi.waitFor(() => expect(trial.isRunning()).toBe(false), { timeout: 500 }));
  }));

  it.live("leaves nothing running that Codex left behind, after an answer or a failure", () => Effect.gen(function* () {
    for (const plan of [{}, { ends: { status: "failed", error: errorOf("No") } }] as const) {
      const trial = yield* attempt({ litters: true, ...plan });
      yield* trial.run();
      yield* Effect.promise(() => vi.waitFor(() => expect(trial.isRunning()).toBe(false), { timeout: 500 }));
    }
  }));
});

describe("Codex's home and key", { timeout: 30_000 }, () => {
  const KEY = "the-operator-s-key";
  const filesUnder = (folder: string) =>
    readdirSync(folder, { recursive: true, withFileTypes: true, encoding: "utf8" }).flatMap((entry) => (entry.isFile() ? [readFileSync(join(entry.parentPath, entry.name), "utf8")] : []));

  // Codex reads no key from its environment here, as `codex exec` did, so it is given one in a request.
  it.live("pays with the operator's key at the operator's address, and keeps the key out of its files, environment and arguments", () => Effect.gen(function* () {
    const trial = yield* attempt({}, { setup: { apiKey: KEY, baseUrl: "https://gateway.test/v1" } });
    const { host } = trial.instance;
    mkdirSync(join(host.isolatedHome, ".codex"));
    writeFileSync(inHome(host.isolatedHome, "auth.json"), '{"tokens":"an account"}');
    expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
    const [start = "", ...sent] = trial.seen().split("\n");
    expect(sent.findIndex((line) => line.includes(`"method":"account/login/start","params":{"type":"apiKey","apiKey":"${KEY}"}`))).toBe(2);
    expect(start).not.toContain(KEY);
    // In memory only: kept in a file, it would take the place of the sign-in there.
    expect(start).toContain(JSON.stringify('cli_auth_credentials_store="ephemeral"'));
    expect(start).toContain(JSON.stringify('openai_base_url="https://gateway.test/v1"'));
    expect(readFileSync(inHome(host.isolatedHome, "auth.json"), "utf8")).toBe('{"tokens":"an account"}');
    expect(filesUnder(host.isolatedHome).join("\n")).not.toContain(KEY);
  }));

  it.live("uses the sign-in when there is no key, never a key found on the machine", () => Effect.gen(function* () {
    const trial = yield* attempt({}, { setup: { baseUrl: "https://gateway.test/v1" }, env: { CODEX_API_KEY: "the-host-s" } });
    mkdirSync(join(trial.home, ".codex"));
    writeFileSync(inHome(trial.home, "auth.json"), '{"tokens":"mine"}');
    expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
    for (const word of ["the-host-s", "account/login/start", "ephemeral", "gateway.test"]) expect(trial.seen()).not.toContain(word);
    expect(trial.seen()).toContain(`"CODEX_HOME":"${join(trial.instance.host.isolatedHome, ".codex")}"`);
    expect(readFileSync(inHome(trial.instance.host.isolatedHome, "auth.json"), "utf8")).toBe('{"tokens":"mine"}');
  }));

  const USERS = `model = "gpt-mine" # my favourite
model_provider = "azure"
approval_policy = "on-request"
sandbox_mode = "danger-full-access"
notify = ["my-notifier"]
mcp_servers.inline.command = "my-server"

[mcp_servers.files]
command = "my-server"
model = "not a setting of Codex"

[model_providers.azure]
base_url = "https://azure.test"

[[hooks.Stop]]
command = "my-hook"

[projects."/work/app"]
trust_level = "trusted"
`;
  const KEPT = `model = "gpt-mine" # my favourite
model_provider = "azure"
[model_providers.azure]
base_url = "https://azure.test"

`;

  // The file was copied whole, so every turn started the user's own MCP servers, hooks and notifier.
  it.live("takes from the user's settings only which model answers and where", () => Effect.gen(function* () {
    expect(modelSettings(USERS)).toBe(KEPT);
    const trial = yield* attempt();
    const { host } = trial.instance;
    for (const home of [host.home, host.isolatedHome]) mkdirSync(join(home, ".codex"));
    writeFileSync(inHome(host.home, "config.toml"), USERS);
    // From an earlier version, and newer than the user's own.
    writeFileSync(inHome(host.isolatedHome, "config.toml"), USERS);
    yield* trial.run();
    expect(readFileSync(inHome(host.isolatedHome, "config.toml"), "utf8")).toBe(KEPT);
    expect(readFileSync(inHome(host.home, "config.toml"), "utf8")).toBe(USERS);
    for (const feature of ["apps", "plugins", "hooks", "goals"]) expect(trial.seen()).toContain(JSON.stringify(`features.${feature}=false`));
  }));

  it.live("forgets the settings that the user has removed", () => Effect.gen(function* () {
    const trial = yield* attempt();
    const { host } = trial.instance;
    mkdirSync(join(host.isolatedHome, ".codex"));
    writeFileSync(inHome(host.isolatedHome, "config.toml"), USERS);
    yield* trial.run();
    expect(readFileSync(inHome(host.isolatedHome, "config.toml"), "utf8")).toBe("");
    expect(existsSync(join(host.home, ".codex"))).toBe(false);
  }));
});

describe("Codex's sign-in", () => {
  it.live("tells a ChatGPT account from an API key, and from neither", () => Effect.gen(function* () {
    const { host } = turnRequest();
    mkdirSync(join(host.home, ".codex"));
    const statusWith = (auth: object) => {
      writeFileSync(inHome(host.home, "auth.json"), JSON.stringify(auth));
      return codexProvider.signIn?.status(host) ?? Effect.die("no sign-in");
    };
    expect(yield* statusWith({ OPENAI_API_KEY: null, tokens: { access_token: "a" } })).toEqual({ oauthStatus: "authenticated", oauthAccount: "ChatGPT" });
    expect(yield* statusWith({ auth_mode: "apikey", OPENAI_API_KEY: "sk-1", tokens: null })).toEqual({ oauthStatus: "authenticated", oauthAccount: "API key, which is billed" });
    expect(yield* statusWith({ OPENAI_API_KEY: null, tokens: null })).toEqual({ oauthStatus: "unauthenticated", oauthAccount: null });
  }));
});

describe("Codex's models", () => {
  it.live("are those it shows in its own picker, each with its levels and tiers", () => Effect.gen(function* () {
    const trial = yield* attempt();
    const levels = (...ids: ReadonlyArray<string>) =>
      ids.map((id) => ({ id, label: id, description: `${id} effort`, ...(id === "medium" ? { isDefault: true } : {}) }));
    const effort = { id: "reasoning_effort", label: "Reasoning effort", type: "select", role: "reasoning" };
    expect(yield* codexProvider.models(trial.instance)).toEqual([
      {
        id: "gpt-a",
        label: "GPT A",
        options: [
          { ...effort, options: levels("low", "medium", "ultra") },
          { id: "service_tier", label: "Service tier", type: "select", options: [{ id: "priority", label: "Fast", description: "Faster, at a higher price" }] },
        ],
      },
      { id: "gpt-b", label: "gpt-b", options: [{ ...effort, options: levels("low", "xhigh") }] },
    ]);
  }));
});

describe("Codex's limits", { timeout: 30_000 }, () => {
  const asked = (plan: Partial<CodexPlan>) => Effect.gen(function* () {
    const trial = yield* attempt(plan);
    return { trial, limits: yield* limitsOf(codexProvider, trial) };
  });
  const RESTART = Date.UTC(2027, 2, 1) / 1000;
  const used = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null = RESTART) => ({ usedPercent, windowDurationMins, resetsAt });
  const weekly = { name: "Weekly", periodMinutes: 10_080, resetsAt: "2027-03-01T00:00:00.000Z" };

  it.live("are those of the plan, whichever comes first, without a conversation", () => Effect.gen(function* () {
    const { trial, limits } = yield* asked({ limits: limitsAnswer(usedOf(null, { primary: used(12, 300, null), secondary: used(55, 10_080) })) });
    expect(limits).toEqual(Result.succeed([{ name: "5 hours", periodMinutes: 300, remainingPct: 88 }, { ...weekly, remainingPct: 45 }]));
    // An older Codex refuses parameters here.
    expect(requests(trial.seen()).slice(2)).toEqual([expect.stringMatching(/^\{"id":\d+,"method":"account\/rateLimits\/read"\}$/)]);
    const { limits: alone } = yield* asked({ limits: limitsAnswer(usedOf("codex", { primary: used(1, 10_080) })) });
    expect(alone).toEqual(Result.succeed([{ ...weekly, remainingPct: 99 }]));
  }));

  it.live("are not those that one model has to itself", () => Effect.gen(function* () {
    const ofOneModel = usedOf("codex_other", { primary: used(100, 10_080) });
    const { limits } = yield* asked({ limits: limitsAnswer(ofOneModel, { codex_other: ofOneModel, codex: usedOf("codex", { secondary: used(20, 10_080) }) }) });
    expect(limits).toEqual(Result.succeed([{ ...weekly, remainingPct: 80 }]));
  }));

  it.live("are unknown, not absent, when Codex does not say", () => Effect.gen(function* () {
    const byKey = yield* asked({ refuses: { "account/rateLimits/read": "chatgpt authentication required to read rate limits" } });
    expect(byKey.limits).toMatchObject({ failure: { message: "Codex (OpenAI) refused account/rateLimits/read: chatgpt authentication required to read rate limits" } });
    const silent = [usedOf(null, {}), usedOf(null, { primary: used(10, null) }), usedOf("codex_other", { primary: used(10, 300) })];
    for (const { limits } of yield* Effect.forEach(silent, (said) => asked({ limits: limitsAnswer(said) }), { concurrency: "unbounded" })) expect(limits).toMatchObject({ failure: { reason: "failed" } });
  }));
});

describe("Codex's output", { timeout: 30_000 }, () => {
  it.live("comes in pieces, and then once more as a whole under the same id", () => Effect.gen(function* () {
    for (const hasty of [false, true]) {
      const trial = yield* attempt({ hasty });
      expect(yield* trial.run()).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
      expect(trial.outputs.flatMap(({ assistantDelta }) => (assistantDelta === undefined ? [] : [assistantDelta]))).toEqual(["Hello ", "there"]);
      const events = trial.outputs.flatMap((output) => output.events);
      const about = (itemId: string) => events.filter((event) => event.itemId === itemId).map(({ detailText, status, appendDelta = false }) => ({ detailText, status, appendDelta }));
      expect(about("turn_1_msg_1")).toEqual([
        { detailText: "Hello ", status: "inProgress", appendDelta: true },
        { detailText: "there", status: "inProgress", appendDelta: true },
        { detailText: ANSWER, status: "completed", appendDelta: false },
      ]);
      expect(about("turn_1_rs_1")).toEqual([
        { detailText: "Saying hello", status: "inProgress", appendDelta: true },
        { detailText: "Saying hello", status: "completed", appendDelta: false },
      ]);
    }
  }));

  it.live("has the last of several messages as its answer", () => Effect.gen(function* () {
    const trial = yield* attempt({ notices: [completed(message("Let me look", "msg_1")), completed(message("Done", "msg_2"))] });
    expect(yield* trial.run()).toMatchObject({ success: { text: "Done" } });
  }));

  it.live("shows a command with what it printed and how it ended", () => Effect.gen(function* () {
    const events = yield* eventsOf([started(command(null, null)), completed(command(2, "no such file")), completed(message(ANSWER))]);
    expect(events.filter(({ itemType }) => itemType === "command_execution")).toEqual([
      { itemId: "turn_1_call_1", itemType: "command_execution", status: "inProgress", title: "ls", detailText: "", payloadJson: '{"command":"ls"}' },
      { itemId: "turn_1_call_1", itemType: "command_execution", status: "failed", title: "ls", detailText: "no such file", payloadJson: '{"command":"ls","exitCode":2}' },
    ]);
  }));

  it.live("shows a call of a tool with what it was given and what came of it", () => Effect.gen(function* () {
    const ends = [calling("completed", { result: resultOf("It costs 12 euros") }), calling("failed", { error: { message: "No such product" } })];
    const events = yield* eventsOf([started(calling("inProgress")), ...ends.map(completed), completed(message(ANSWER))]);
    const asked = JSON.stringify({ tool: GIVEN_TOOL.name, input: GIVEN_TOOL.input });
    expect(events.filter(({ itemType }) => itemType === "mcp_tool_call")).toMatchObject([
      { status: "inProgress", title: GIVEN_TOOL.name, detailText: "", payloadJson: asked },
      { status: "completed", title: GIVEN_TOOL.name, detailText: "It costs 12 euros", payloadJson: asked },
      { status: "failed", title: GIVEN_TOOL.name, detailText: "No such product", payloadJson: asked },
    ]);
  }));

  // Used as they are, the ids of two turns could meet in the stream table's primary key (500, dropped by the worker).
  it.live("scopes item ids to the turn so they never collide across turns or runs", () => Effect.gen(function* () {
    const events = yield* eventsOf(ANSWERING, { turnId: "turn_b" });
    expect(events.length).toBeGreaterThan(5);
    expect(events.every(({ itemId }) => itemId.startsWith("turn_b_"))).toBe(true);
  }));

  // Codex's input tokens already include the cached ones (OpenAI usage semantics), so
  // adding them again doubled the context usage shown for every cached turn.
  it.live("counts cached input once, and goes on counting when a compacted conversation starts over", () => Effect.gen(function* () {
    const usage = (...notices: CodexPlan["notices"]) => Effect.map(Effect.flatMap(attempt({ notices: [completed(message(ANSWER)), ...notices] }), ({ run }) => run()), (ended) => Result.getOrThrow(ended).usage);
    expect(yield* usage(tokens(100, 90, 5), tokens(24_763, 24_448, 122))).toMatchObject({ usedTokens: 24_763 + 122, cachedTokens: 24_448 });
    expect(yield* usage(tokens(100, 90, 5), tokens(40, 0, 1), tokens(60, 10, 3))).toMatchObject({ usedTokens: 100 + 5 + 20 + 2, cachedTokens: 100 });
    expect(yield* usage()).toBeUndefined();
  }));

  // @spec INV-DUR-071
  it.live("tells each kind of token apart, and none that the conversation had used before, whether or not Codex says how many", () => Effect.gen(function* () {
    const first = [400, 200, 20, 50] as const;
    const facts = (conversation: { readonly nativeSessionId: string; readonly fork?: boolean } | undefined, last: typeof first | readonly [0, 0, 0]) => Effect.gen(function* () {
      const before = conversation ? USED_BEFORE : 0;
      const notices = [completed(message(ANSWER)), tokensSoFar([before + 400, 200, 20, 50], last), tokensSoFar([before + 1000, 600, 50, 100], [600, 400, 30, 50])];
      const { tokens: kinds, usage } = Result.getOrThrow(yield* (yield* attempt({ notices }, { conversation })).run());
      return { kinds, usage };
    });
    const own = { kinds: { input: 300, cacheRead: 600, cacheWrite: 100, output: 50 }, usage: { usedTokens: 1050, cachedTokens: 600 } };
    expect(yield* facts(undefined, first)).toMatchObject(own);
    // The last answer says nothing here, as when the conversation was compacted first.
    expect(yield* facts({ nativeSessionId: "th_1" }, [0, 0, 0])).toMatchObject(own);
    expect(yield* facts({ nativeSessionId: "th_1", fork: true }, first)).toMatchObject(own);
  }));

  // @spec INV-DUR-071
  it("tells what was used before the turn is over, also when an older Codex does not say what its cache was given", () => {
    const told: Array<LineEvents["tokens"]> = [];
    const reader = makeTurnReader("turn_a", { onOutput: ({ tokens: kinds }) => void told.push(kinds), onEnd: () => undefined });
    reader.begin("th_1", "turn_1");
    const total = { totalTokens: 12, inputTokens: 10, cachedInputTokens: 4, outputTokens: 2 };
    reader.receive("thread/tokenUsage/updated", { threadId: "th_1", turnId: "turn_1", tokenUsage: { total, last: total, modelContextWindow: null } });
    expect(told).toEqual([{ input: 6, cacheRead: 4, cacheWrite: 0, output: 2 }]);
  });
});

describe("a turn of Codex that fails", { timeout: 30_000 }, () => {
  const failing = (codexErrorInfo: CodexErrorInfo | null, text = "It did not work") => failureWith({ notices: [], ends: { status: "failed", error: errorOf(text, codexErrorInfo) } });

  it.live("is told apart by Codex's own name for the error, and else by its message", () => Effect.gen(function* () {
    const reasons = yield* Effect.all([
      failing("usageLimitExceeded"),
      failing("serverOverloaded"),
      failing({ responseTooManyFailedAttempts: { httpStatusCode: 429 } }),
      failing("unauthorized"),
      failing({ httpConnectionFailed: { httpStatusCode: 401 } }),
      failing("cyberPolicy"),
      failing({ httpConnectionFailed: { httpStatusCode: null } }),
      failing("other", "You have hit your usage limit."),
      failing(null, "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header"),
      failing("contextWindowExceeded"),
    ], { concurrency: "unbounded" });
    expect(reasons.map(({ reason }) => reason)).toEqual([
      "rate_limited",
      "rate_limited",
      "rate_limited",
      "signed_out",
      "signed_out",
      "refused",
      "failed",
      "rate_limited",
      "signed_out",
      "failed",
    ]);
  }));

  it.live("keeps its conversation, what was said and what it used, and shows its error once", () => Effect.gen(function* () {
    const error = errorOf("The stream broke", null, "after 5 tries");
    const trial = yield* attempt({
      notices: [completed(message("Half an answer")), tokens(10, 4, 2), { method: "error", params: { error, willRetry: false } }],
      ends: { status: "failed", error },
    });
    expect(failureOf(yield* trial.run())).toMatchObject({ message: "The stream broke (after 5 tries)", said: "Half an answer", nativeSessionId: "conv-new", tokens: { input: 6, cacheRead: 4, cacheWrite: 0, output: 2 } });
    expect(trial.outputs.flatMap(({ events }) => events).filter(({ status }) => status === "failed")).toHaveLength(1);
  }));

  it.live("does not fail for an error that Codex got over", () => Effect.gen(function* () {
    const [first, ...rest] = [{ method: "error", params: { error: errorOf("Reconnecting: 429"), willRetry: true } } as const, ...ANSWERING];
    expect(yield* (yield* attempt({ notices: [first, ...rest] })).run()).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
  }));

  it.live("does not wait for a program that dies half way", () => Effect.gen(function* () {
    const failure = yield* failureWith({ notices: ANSWERING.slice(0, 7), ends: { exitCode: 3, stderr: "out of luck" } });
    expect(failure).toMatchObject({ reason: "crashed", retryable: true, exitCode: 3, message: "out of luck", said: "Hello", nativeSessionId: "conv-new" });
  }));

  it.live("does not wait for a program that dies before it answers", () => Effect.gen(function* () {
    const dead = (exitCode: number) => failureWith({ hasty: true, notices: [], ends: { exitCode, stderr: "" } });
    expect(yield* dead(1)).toMatchObject({ reason: "crashed", exitCode: 1, nativeSessionId: "conv-new" });
    expect(yield* dead(0)).toMatchObject({ reason: "crashed", exitCode: 0 });
  }));

  it.live("does not wait for another end when it cannot read the one it got", () => Effect.gen(function* () {
    expect(yield* failureWith({ ends: "with nonsense" })).toMatchObject({ reason: "failed", said: ANSWER });
  }));

  it.live("was stopped by Codex", () => Effect.gen(function* () {
    expect(yield* failureWith({ notices: [], ends: { status: "interrupted", error: null } })).toMatchObject({ reason: "interrupted", retryable: true });
  }));

  it.live("says what Codex refused before there was a turn", () => Effect.gen(function* () {
    expect(yield* failureWith({ refuses: { "thread/resume": "no rollout found for thread id th_1" } }, { conversation: { nativeSessionId: "th_1" } })).toMatchObject({
      reason: "failed",
      message: "Codex (OpenAI) refused thread/resume: no rollout found for thread id th_1",
    });
    expect(yield* failureWith({ refuses: { "turn/start": "please log in" } })).toMatchObject({ reason: "signed_out", nativeSessionId: "conv-new" });
  }));
});
