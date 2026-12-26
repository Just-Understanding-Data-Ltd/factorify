import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { type ToolServer, turnProcess } from "@factorify/provider-core/node";
import { ANSWER, cliStandIn, describeProvider, failureOf, GIVEN_TOOL, limitsOf, type Recording, SOMETHING_BROKE, tryTurn, turnRequest } from "@factorify/provider-testing";
import { Effect, Result, type Schema } from "effect";
import { antigravityAgent, antigravityProvider, readStatus } from "./index";
import { readLine } from "./lines";

const init = { event: "init", conversation_id: "agy-conv-99" };
const step = { conversation_id: "agy-conv-99", step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: ANSWER };
const result = {
  event: "result",
  result: {
    conversation_id: "agy-conv-99",
    status: "SUCCESS",
    response: `${ANSWER}\n`,
    usage: { input_tokens: 1200, output_tokens: 15, thinking_tokens: 30, total_tokens: 1245 },
  },
};

/** A call as agy 1.6.3 tells of it, first as it starts and then as it ends. */
const NAMED = `mcp_factorify_${GIVEN_TOOL.name}`;
const toolStep = (state: string, came: object = {}) => ({
  event: "step_update",
  step_update: { ...step, step_type: "tool", text_delta: undefined, state, tool_name: NAMED, tool_info: { name: NAMED, parameters: GIVEN_TOOL.input, ...came } },
});

const recordings = {
  answers: { lines: [init, { event: "step_update", step_update: step }, result] },
  "uses a tool": { lines: [init, toolStep("ACTIVE"), toolStep("DONE", { output: ANSWER }), { event: "step_update", step_update: { ...step, step_index: 2 } }, result] },
  fails: { lines: [init], stderr: `Error: ${SOMETHING_BROKE}\n`, exitCode: 1 },
  "is rate limited": { lines: [init, { type: "error", error: { message: "RESOURCE_EXHAUSTED: quota exceeded (429)" } }] },
  "is signed out": { lines: [], stderr: "Error: not logged in. Run agy login\n", exitCode: 1 },
};

describeProvider(antigravityProvider, cliStandIn(recordings), (_id, value) => `"--effort","${String(value)}"`);

describe("Antigravity's command", () => {
  it("starts and resumes a conversation, and starts a new one for a fork", () => {
    const flags = (fork?: boolean) =>
      turnProcess(antigravityAgent, turnRequest({ prompt: "Go", ...(fork === undefined ? {} : { conversation: { nativeSessionId: "n-1", fork } }) })).args.join(" ");
    expect(flags()).toMatch(/--print=Go$/);
    expect(flags(false)).toContain("--conversation n-1");
    expect(flags(true)).not.toContain("n-1");
  });

  it("is held to the schema of the answer, when it can read that", () => {
    const args = (answerSchema?: Schema.JsonObject) => turnProcess(antigravityAgent, turnRequest({ answerSchema })).args;
    const schema = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };
    expect(args(schema)[args(schema).indexOf("--json-schema") + 1]).toBe(JSON.stringify(schema));
    expect(args({ type: "string" })).toEqual(args());
  });

  it("never pays with a key found on the machine", () => {
    const env = { GEMINI_API_KEY: "the-host-s" };
    expect(turnProcess(antigravityAgent, turnRequest({ env })).env).not.toHaveProperty("GEMINI_API_KEY");
    expect(turnProcess(antigravityAgent, turnRequest({ env, setup: { apiKey: "user-key" } })).env["GEMINI_API_KEY"]).toBe("user-key");
  });

  it("takes the user's sign-in with it but not their instructions, nor a link into the Desktop", () => {
    const request = turnRequest();
    const { home, isolatedHome } = request.host;
    for (const folder of [".gemini", "Desktop"]) mkdirSync(join(home, folder));
    for (const file of [".gemini/oauth_creds.json", ".gemini/GEMINI.md", "Desktop/notes.md"]) writeFileSync(join(home, file), "x");
    symlinkSync(join(home, "Desktop", "notes.md"), join(home, ".gemini", "notes.md"));
    expect(turnProcess(antigravityAgent, request).env["HOME"]).toBe(isolatedHome);
    expect(["oauth_creds.json", "GEMINI.md", "notes.md"].map((file) => existsSync(join(isolatedHome, ".gemini", file)))).toEqual([true, false, false]);
  });

  it("does not take its key to an address other than its own", () => {
    expect(antigravityProvider.missingSetup({ apiKey: "k", baseUrl: "https://gateway.test" })).toMatch(/remove the base URL/);
    expect(antigravityProvider.missingSetup({ apiKey: "k" })).toBeUndefined();
    expect(antigravityProvider.missingSetup({ baseUrl: "https://gateway.test" })).toBeUndefined();
  });
});

describe("Antigravity's home for a turn with tools", () => {
  const CLI = ".gemini/antigravity-cli";
  const SIGN_IN = `${CLI}/antigravity-oauth-token`;
  const SERVERS = ".gemini/config/mcp_config.json";
  const tools: ToolServer = { url: "http://127.0.0.1:9/mcp", token: "of-this-turn", names: ["look_up_price"], within: (env) => env, wasAsked: () => true };

  /** What the program finds in its home, with these files in the user's own. */
  const opened = (files: Readonly<Record<string, string>> = {}) => {
    const request = turnRequest();
    const { home: usersHome, isolatedHome } = request.host;
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(usersHome, file)), { recursive: true });
      writeFileSync(join(usersHome, file), text, { mode: 0o600 });
    }
    const { args, env, clear } = turnProcess(antigravityAgent, request, {}, tools);
    const home = env["HOME"] ?? "";
    const inHome = (file: string) => join(home, file);
    return {
      usersHome,
      isolatedHome,
      inHome,
      read: (file: string) => readFileSync(inHome(file), "utf8"),
      allowed: () => readFileSync(args[args.indexOf("--settings") + 1] ?? "", "utf8"),
      clear: clear ?? expect.unreachable("a home of the turn's own should be cleared away"),
    };
  };

  it("names the turn's server there and no other, in a file that only its owner can read", () => {
    const cached = `${CLI}/mcp/mine/a_tool.json`;
    const { inHome, read } = opened({ [SERVERS]: '{"mcpServers":{"mine":{"serverUrl":"https://mine.test"}}}', [cached]: "{}" });
    expect(read(SERVERS)).toContain('"serverUrl":"http://127.0.0.1:9/mcp"');
    expect(read(SERVERS)).not.toContain("mine");
    // It keeps what it has read of a server by the server's name, which is the same in every turn.
    expect(existsSync(inHome(cached))).toBe(false);
    expect((lstatSync(inHome(SERVERS)).mode & 0o777).toString(8)).toBe("600");
    expect((lstatSync(inHome("")).mode & 0o777).toString(8)).toBe("700");
  });

  it("allows the turn's tools besides what the user allows, and needs no settings of theirs", () => {
    const allowed = (settings: Readonly<Record<string, string>>) => opened(settings).allowed();
    const tool = "mcp(factorify/look_up_price)";
    const own = { permissions: { allow: ["command(git status)"], deny: ["command(git push)"] } };
    // What one turn is given takes the place of the user's own list, but not of the other settings.
    expect(allowed({ [`${CLI}/settings.json`]: JSON.stringify(own) })).toBe(JSON.stringify({ permissions: { allow: ["command(git status)", tool] } }));
    for (const settings of [{}, { [`${CLI}/settings.json`]: "not JSON" }, { [`${CLI}/settings.json`]: '{"permissions":{"allow":7}}' }]) {
      expect(allowed(settings)).toBe(JSON.stringify({ permissions: { allow: [tool] } }));
    }
  });

  it.each([
    ["the user has used it", { [`${CLI}/settings.json`]: "{}" }],
    ["nobody has used it", {}],
  ])("leaves the conversation where the next turn finds it, on a machine where %s", (_, files) => {
    const { isolatedHome, inHome, clear } = opened(files);
    writeFileSync(inHome(`${CLI}/conversations/c1.db`), "what was said");
    clear();
    expect(readFileSync(join(isolatedHome, CLI, "conversations", "c1.db"), "utf8")).toBe("what was said");
  });

  it("keeps a sign-in that agy renewed, and nothing else of the turn's own", () => {
    const { usersHome, isolatedHome, inHome, read, clear } = opened({ [SIGN_IN]: "the old one", ".gemini/GEMINI.md": "mine" });
    expect(read(SIGN_IN)).toBe("the old one");
    // As agy writes it: a new file, moved to where the link was.
    writeFileSync(inHome(`${SIGN_IN}.tmp`), "a new one", { mode: 0o600 });
    renameSync(inHome(`${SIGN_IN}.tmp`), inHome(SIGN_IN));
    mkdirSync(inHome(`${CLI}/mcp/factorify`), { recursive: true });
    // It would be written over what another turn has in use by now.
    writeFileSync(inHome(`${CLI}/conversation_summaries.db`), "a list of its own");
    clear();
    expect(readFileSync(join(usersHome, SIGN_IN), "utf8")).toBe("a new one");
    expect((lstatSync(join(usersHome, SIGN_IN)).mode & 0o777).toString(8)).toBe("600");
    expect(existsSync(inHome(""))).toBe(false);
    expect(readdirSync(join(isolatedHome, ".gemini", "config"))).toEqual(["projects"]);
    expect(readdirSync(join(usersHome, CLI)).sort()).toEqual(["antigravity-oauth-token", "brain", "conversations"]);
  });
});

describe("Antigravity's sign-in", () => {
  // Without --no-browser, agy waits for a browser on the worker's own machine and never reads a code: the sign-in did not end.
  it("shows a link and waits for the code, whatever browser the worker's machine has", () => {
    expect(antigravityProvider.signIn?.login?.({}, turnRequest().host)).toMatchObject({ bin: "agy", args: ["login", "--no-browser"] });
  });

  it("tells who is signed in", () => {
    const signedIn = { oauthStatus: "authenticated", oauthAccount: "dev@example.com" };
    expect(readStatus({ code: 0, stdout: "Signed in as dev@example.com (Google OAuth).\n", stderr: "" })).toEqual(signedIn);
    expect(readStatus({ code: 0, stdout: "Signed in as dev@example.com.\n", stderr: "" })).toEqual(signedIn);
    expect(readStatus({ code: 1, stdout: "", stderr: "Error: not signed in; run 'agy login' to sign in\n" })).toEqual({ oauthStatus: "unauthenticated", oauthAccount: null });
  });

  it.each([
    ["took too long", { code: 1, stdout: "", stderr: "" }],
    ["is of a version that cannot tell", { code: 2, stdout: "", stderr: "flag provided but not defined: -status\n" }],
    ["says something else", { code: 0, stdout: "Welcome!\n", stderr: "" }],
  ])("does not call anyone signed out because agy %s", (_, answer) => {
    expect(readStatus(answer)).toEqual({ oauthStatus: "unknown", oauthAccount: null });
  });
});

describe("Antigravity's output", () => {
  const read = (line: object) => readLine(JSON.stringify(line), "turn_1", 1);

  it("has what fits the schema as its answer, and none of the tries before it", () => {
    const tries = { ...result.result, response: '{"score":85}\n{"score":8}\n', structured_output: { score: 8 } };
    expect(read({ ...result, result: tries }).finalAssistantText).toBe('{"score":8}');
    expect(read({ ...result, result: { ...tries, structured_output: null } }).finalAssistantText).toBe(tries.response.trim());
  });

  it("reads the conversation, each step and the result with its usage", () => {
    expect(read(init).nativeSessionId).toBe("agy-conv-99");
    expect(read({ event: "step_update", step_update: step })).toMatchObject({ assistantDelta: ANSWER, events: [{ itemType: "message_delta" }] });
    const ended = read(result);
    expect(ended.finalAssistantText).toBe(ANSWER);
    expect(ended.events).toContainEqual(expect.objectContaining({ itemType: "token_usage", usedTokens: 1245, reasoningTokens: 30 }));
  });

  it("reads what a tool was asked and what came of it, also when the call was refused", () => {
    const shown = (line: object) => read(line).events;
    const call = { itemId: "turn_1_tool_1", itemType: "mcp_tool_call", title: NAMED };
    const [started] = shown(toolStep("ACTIVE"));
    expect(started).toMatchObject({ ...call, status: "inProgress", detailText: "" });
    expect(started?.payloadJson).toContain(`"input":${JSON.stringify(GIVEN_TOOL.input)}`);
    expect(shown(toolStep("DONE", { output: "It costs 12 euros" }))).toMatchObject([{ ...call, status: "completed", detailText: "It costs 12 euros" }]);
    const refused = { error: { type: "TOOL_ERROR", message: "permission check failed" } };
    expect(shown(toolStep("ERROR", refused))).toMatchObject([{ ...call, status: "failed", detailText: "permission check failed" }]);
  });

  it.live("does not take what it said before an error for its answer", () => Effect.gen(function* () {
    const broken = { event: "result", result: { ...result.result, status: "ERROR", error: SOMETHING_BROKE } };
    const trial = yield* tryTurn(antigravityProvider, cliStandIn({ ...recordings, answers: { lines: [init, broken] } }), "answers");
    expect(failureOf(yield* trial.run())).toMatchObject({ reason: "failed", said: ANSWER, message: SOMETHING_BROKE });
  }));

  it.live("fails with why when it ends with nothing but an error", () => Effect.gen(function* () {
    const piece = { event: "step_update", step_update: { ...step, text_delta: "Half an" } };
    const broken = { event: "result", result: { status: "ERROR", error: "quota exceeded" } };
    const trial = yield* tryTurn(antigravityProvider, cliStandIn({ ...recordings, answers: { lines: [init, piece, broken] } }), "answers");
    expect(failureOf(yield* trial.run())).toMatchObject({ reason: "rate_limited", said: "Half an", message: "quota exceeded" });
  }));
});

describe("Antigravity's limits", () => {
  const asked = (says: Recording) => Effect.gen(function* () {
    const trial = yield* tryTurn(antigravityProvider, cliStandIn({ ...recordings, answers: says }), "answers");
    return { trial, limits: yield* limitsOf(antigravityProvider, trial) };
  });
  const usage = (...groups: ReadonlyArray<object>): Recording => ({ lines: [{ status: "SUCCESS", command: { name: "usage", data: { description: "", groups } } }] });
  const week = { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9254, reset_time: "2027-03-01T12:00:00Z" };
  const hours = { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 };

  it.live("are read for each family of models, without a turn", () => Effect.gen(function* () {
    const { trial, limits } = yield* asked(usage({ name: "Gemini Models", description: "", buckets: [week] }, { name: "Claude and GPT models", buckets: [hours] }));
    expect(limits).toEqual(
      Result.succeed([
        { name: "Weekly", models: { label: "Gemini", words: ["gemini"], isUsual: true }, periodMinutes: 10_080, remainingPct: 92.5, resetsAt: "2027-03-01T12:00:00.000Z" },
        { name: "5 hours", models: { label: "Claude and GPT", words: ["claude", "gpt"] }, periodMinutes: 300, remainingPct: 100 },
      ]),
    );
    expect(trial.seen()).toContain('"args":["usage","--json"]');
    expect(trial.starts()).toBe(1);
  }));

  it.live("are read past what this version does not know", () => Effect.gen(function* () {
    const odd = [{ ...week, window: "blue moon" }, { window: "weekly" }, 7, { ...hours, reset_time: null, more: true }];
    expect((yield* asked(usage({ name: "Gemini", buckets: odd }, { title: "Of another shape" }))).limits).toMatchObject({ success: [{ name: "5 hours", remainingPct: 100 }] });
  }));

  it.live("are unknown, not absent, when it does not say", () => Effect.gen(function* () {
    const signedOut = { lines: [], stderr: "Error: Please sign in to view account usage.\n", exitCode: 1 };
    expect((yield* asked(signedOut)).limits).toMatchObject({ failure: { message: "Antigravity (agy) did not say what is left of its limits: Error: Please sign in to view account usage." } });
    const older = { lines: [], stderr: 'Error: unexpected argument "usage".\n', exitCode: 2 };
    for (const says of [older, { lines: [{ status: "ERROR" }] }, usage(), recordings.answers]) expect(Result.isFailure((yield* asked(says)).limits)).toBe(true);
  }));
});
