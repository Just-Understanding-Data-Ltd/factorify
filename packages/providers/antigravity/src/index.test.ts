import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readStreamLine } from "@factorify/provider-core";
import { turnProcess } from "@factorify/provider-core/node";
import { ANSWER, cliStandIn, describeProvider, failureOf, SOMETHING_BROKE, tryTurn, turnRequest } from "@factorify/provider-testing";
import { describe, expect, it } from "vitest";
import { antigravityAgent, antigravityProvider } from "./index";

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

describe("Antigravity's output", () => {
  const readLine = (line: object) => readStreamLine(antigravityAgent.readLine, JSON.stringify(line), "turn_1", 1);

  it("reads the conversation, each step and the result with its usage", () => {
    expect(readLine(init).nativeSessionId).toBe("agy-conv-99");
    expect(readLine({ event: "step_update", step_update: step })).toMatchObject({ assistantDelta: ANSWER, events: [{ itemType: "message_delta" }] });
    const ended = readLine(result);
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
