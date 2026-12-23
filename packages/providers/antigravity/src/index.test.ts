import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { turnProcess } from "@factorify/provider-core/node";
import { ANSWER, cliStandIn, describeProvider, failureOf, limitsOf, type Recording, SOMETHING_BROKE, tryTurn, turnRequest } from "@factorify/provider-testing";
import { Result } from "effect";
import { describe, expect, it } from "vitest";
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

const recordings = {
  answers: { lines: [init, { event: "step_update", step_update: step }, result] },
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

  it("reads the conversation, each step and the result with its usage", () => {
    expect(read(init).nativeSessionId).toBe("agy-conv-99");
    expect(read({ event: "step_update", step_update: step })).toMatchObject({ assistantDelta: ANSWER, events: [{ itemType: "message_delta" }] });
    const ended = read(result);
    expect(ended.finalAssistantText).toBe(ANSWER);
    expect(ended.events).toContainEqual(expect.objectContaining({ itemType: "token_usage", usedTokens: 1245, reasoningTokens: 30 }));
  });

  it("does not take what it said before an error for its answer", async () => {
    const broken = { event: "result", result: { ...result.result, status: "ERROR", error: SOMETHING_BROKE } };
    const trial = await tryTurn(antigravityProvider, cliStandIn({ ...recordings, answers: { lines: [init, broken] } }), "answers");
    expect(failureOf(await trial.run())).toMatchObject({ reason: "failed", said: ANSWER, message: SOMETHING_BROKE });
  });

  it("fails with why when it ends with nothing but an error", async () => {
    const piece = { event: "step_update", step_update: { ...step, text_delta: "Half an" } };
    const broken = { event: "result", result: { status: "ERROR", error: "quota exceeded" } };
    const trial = await tryTurn(antigravityProvider, cliStandIn({ ...recordings, answers: { lines: [init, piece, broken] } }), "answers");
    expect(failureOf(await trial.run())).toMatchObject({ reason: "rate_limited", said: "Half an", message: "quota exceeded" });
  });
});

describe("Antigravity's limits", () => {
  const asked = async (says: Recording) => {
    const trial = await tryTurn(antigravityProvider, cliStandIn({ ...recordings, answers: says }), "answers");
    return { trial, limits: await limitsOf(antigravityProvider, trial) };
  };
  const usage = (...groups: ReadonlyArray<object>): Recording => ({ lines: [{ status: "SUCCESS", command: { name: "usage", data: { description: "", groups } } }] });
  const week = { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9254, reset_time: "2027-03-01T12:00:00Z" };
  const hours = { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 };

  it("are read for each family of models, without a turn", async () => {
    const { trial, limits } = await asked(usage({ name: "Gemini Models", description: "", buckets: [week] }, { name: "Claude and GPT models", buckets: [hours] }));
    expect(limits).toEqual(
      Result.succeed([
        { name: "Weekly", models: { label: "Gemini", words: ["gemini"], isUsual: true }, periodMinutes: 10_080, remainingPct: 92.5, resetsAt: "2027-03-01T12:00:00.000Z" },
        { name: "5 hours", models: { label: "Claude and GPT", words: ["claude", "gpt"] }, periodMinutes: 300, remainingPct: 100 },
      ]),
    );
    expect(trial.seen()).toContain('"args":["usage","--json"]');
    expect(trial.starts()).toBe(1);
  });

  it("are read past what this version does not know", async () => {
    const odd = [{ ...week, window: "blue moon" }, { window: "weekly" }, 7, { ...hours, reset_time: null, more: true }];
    expect((await asked(usage({ name: "Gemini", buckets: odd }, { title: "Of another shape" }))).limits).toMatchObject({ success: [{ name: "5 hours", remainingPct: 100 }] });
  });

  it("are unknown, not absent, when it does not say", async () => {
    const signedOut = { lines: [], stderr: "Error: Please sign in to view account usage.\n", exitCode: 1 };
    expect((await asked(signedOut)).limits).toMatchObject({ failure: { message: "Antigravity (agy) did not say what is left of its limits: Error: Please sign in to view account usage." } });
    const older = { lines: [], stderr: 'Error: unexpected argument "usage".\n', exitCode: 2 };
    for (const says of [older, { lines: [{ status: "ERROR" }] }, usage(), recordings.answers]) expect(Result.isFailure((await asked(says)).limits)).toBe(true);
  });
});
