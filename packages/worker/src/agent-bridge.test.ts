/** One turn of a run's conversation with a real program, a stand-in for the agent's own. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import { type ClaimSpendLimits, pendingOperatorTurn } from "@factorify/application/control-plane/worker";
import { fakeClaude } from "@factorify/provider-testing";
import type { StepUsage } from "@factorify/sdk/protocol";
import { interceptFetch, must, tempDir } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { runAgentTurn } from "./agent-bridge";
import { makeControlPlaneClient } from "./client";
import { claimedRun, fakeCredential, fakeProgram } from "./testing";

const decodeChat = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.String })) })),
);
const decodeStreamEvent = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      itemId: Schema.optional(Schema.String),
      itemType: Schema.String,
      status: Schema.String,
      appendDelta: Schema.optional(Schema.Boolean),
      detailText: Schema.optional(Schema.String),
    }),
  ),
);
const ON_A_KEY = { providerId: "claude", authMode: "api_key", apiKey: "a-test-key" };

const message = (session_id: string, turn_index: number, role: string, content_text: string, extra: Readonly<Record<string, string>> = {}) => ({
  id: `${session_id}-${turn_index}`,
  session_id,
  run_id: "run_fake",
  stage_id: "build",
  turn_index,
  role,
  mode: "normal",
  content_text,
  attachments_json: "[]",
  metadata_json: "{}",
  created_at: "2026-12-21T07:00:00Z",
  ...extra,
});
const session = (session_id: string, protocol: string, extra: Readonly<Record<string, string | number | null>> = {}) => ({
  session_id,
  protocol,
  provider_id: protocol === "claude-agent-rpc" ? "claude" : protocol,
  run_id: "run_fake",
  stage_id: "build",
  native_session_id: "",
  workspace_path: null,
  parent_session_id: null,
  forked_from_turn: null,
  status: "active",
  created_at: "2026-12-21T07:00:00Z",
  updated_at: "2026-12-21T07:00:00Z",
  ...extra,
});

interface Conversation {
  readonly sessions?: ReadonlyArray<ReturnType<typeof session>>;
  readonly messages?: ReadonlyArray<ReturnType<typeof message>>;
}

/** A `claude` that carries out these lines, and a control plane that holds this conversation. */
const fakeClaudeTurn = (script: ReadonlyArray<string>, conversation: Conversation = {}, postDelayMs: (path: string, body: string) => number = () => 0) => {
  const bin = tempDir();
  const workspacePath = tempDir();
  fakeClaude(bin, script);
  vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
  const posted: Array<{ readonly path: string; readonly body: string }> = [];
  const { sessions = [], messages = [message("s1", 1, "user", "Do it")] } = conversation;
  interceptFetch((url, init) => {
    const { pathname: path } = new URL(url);
    if (init?.method === "GET") return Response.json(path.endsWith("/sessions") ? { sessions } : { runId: "run_fake", messages });
    if (path.endsWith("/credentials/resolve")) return Response.json({ providerId: "claude", authMode: "oauth" });
    const body = typeof init?.body === "string" ? init.body : "";
    const record = () => {
      posted.push({ path, body });
      return Response.json({ ok: true, message: message("s1", 9, "assistant", "") });
    };
    const delay = postDelayMs(path, body);
    return delay > 0 ? new Promise<Response>((resolve) => setTimeout(() => resolve(record()), delay)) : record();
  });
  const client = makeControlPlaneClient({ baseUrl: "http://cp.test", bearerToken: "t", workerId: "w1" });
  const run = { ...claimedRun("run_fake"), current_stage: "build", attempts: 1 };
  /** Answer the message that waits in the conversation. */
  const answer = ({ timeoutMs = 180_000, ...options }: { readonly signal?: AbortSignal; readonly spendLimits?: ClaimSpendLimits; readonly timeoutMs?: number; readonly onUsed?: (usage: StepUsage) => void } = {}) =>
    Effect.gen(function* () {
      const conversations = yield* client.getConversations(run.id);
      const waiting = must(pendingOperatorTurn(conversations.messages), "a message to answer");
      const its = conversations.sessions.find(({ session_id }) => session_id === waiting.session_id);
      return yield* runAgentTurn({ run, client, conversations, message: waiting, session: its, workspacePath, signal: new AbortController().signal, retryBaseMs: 1, stage: { timeoutMs, model: undefined }, ...options });
    });
  return { bin, answer, posted, transcript: () => posted.filter(({ path }) => path.endsWith("/messages") || path.endsWith("/sessions")) };
};

describe("an agent's turn", () => {
  // Abort and the 180 s timeout sent SIGTERM only, and the turn waited for every pipe to
  // close. A CLI that ignored SIGTERM, or a grandchild holding stdout, kept the job (and
  // its renewed lease and worker slot) alive indefinitely.
  it.effect("ends when aborted, even when the CLI and its children ignore SIGTERM", () => Effect.gen(function* () {
    const { answer } = fakeClaudeTurn(["trap '' TERM", "cat > /dev/null", "sleep 60 &", "sleep 60"]);
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 300);
    const started = Date.now();
    expect(yield* answer({ signal: ctrl.signal })).toMatchObject({ ok: false });
    expect(Date.now() - started).toBeLessThan(12_000);
  }), 20_000);

  it.effect("reports a CLI that exits before reading its prompt, instead of crashing with EPIPE", () => Effect.gen(function* () {
    // Far larger than a pipe buffer, so the write is still pending when the CLI exits.
    const { bin, answer } = fakeClaudeTurn([], { messages: [message("s1", 1, "user", "x".repeat(4 * 1024 * 1024))] });
    fakeProgram(bin, "claude", ["exit 3"]);
    expect(yield* answer()).toMatchObject({ ok: false, errorSignature: "agent_exit_3" });
  }));

  it.effect("is refused for a protocol this worker does not know, rather than given to another agent", () => Effect.gen(function* () {
    const { answer } = fakeClaudeTurn(["echo ran"], { sessions: [session("s1", "future-agent")], messages: [message("s1", 1, "user", "Go")] });
    expect(yield* answer()).toMatchObject({ ok: false, errorSignature: "unknown_agent_protocol" });
  }));

  // Claude prices every turn, also one its own subscription pays for.
  it.effect("costs what the agent says only when a key paid for it", () => Effect.gen(function* () {
    const { answer } = fakeClaudeTurn(["cat > /dev/null", `echo '{"type":"result","result":"Done","total_cost_usd":0.02}'`]);
    expect(yield* answer()).toMatchObject({ ok: true, costMillicents: 0 });
    fakeCredential(() => ON_A_KEY);
    expect(yield* answer()).toMatchObject({ ok: true, costMillicents: 2_000 });
  }));

  // The price of a turn that a subscription pays for was thrown away, and nobody can ask for it again.
  // @spec INV-DUR-071
  it.effect("says once what it used, whoever pays and however it ends, and nothing of one that came to nothing", () => Effect.gen(function* () {
    const used: Array<StepUsage> = [];
    const onUsed = (usage: StepUsage) => void used.push(usage);
    const priced = { type: "result", total_cost_usd: 0.02, usage: { input_tokens: 5, output_tokens: 7 }, modelUsage: { "claude-sonnet-9": { inputTokens: 5, cacheReadInputTokens: 60, outputTokens: 7 } } };
    const says = (...lines: ReadonlyArray<object>) => lines.map((line) => `echo '${JSON.stringify(line)}'`);
    const init = { type: "system", subtype: "init", model: "claude-sonnet-9", session_id: "native-1" };
    const reads = "cat > /dev/null";
    const facts = { providerId: "claude", model: "claude-sonnet-9", listPriceMillicents: 2_000, tokens: { input: 5, cacheRead: 60, cacheWrite: 0, output: 7 } };

    const { answer } = fakeClaudeTurn([reads, ...says(init, { ...priced, result: "Done" })]);
    expect(yield* answer({ onUsed })).toMatchObject({ ok: true, costMillicents: 0 });
    expect(used.splice(0)).toMatchObject([{ ...facts, authMode: "oauth", ok: true }]);
    fakeCredential(() => ON_A_KEY);
    expect(yield* answer({ onUsed })).toMatchObject({ ok: true, costMillicents: 2_000 });
    expect(used.splice(0)).toMatchObject([{ ...facts, authMode: "api_key", ok: true }]);

    const broken = fakeClaudeTurn([reads, ...says(init, { ...priced, is_error: true, result: "It broke" })]);
    expect(yield* broken.answer({ onUsed })).toMatchObject({ ok: false });
    const slow = fakeClaudeTurn([reads, ...says(init, { ...priced, result: "Done" }), "sleep 30"]);
    expect(yield* slow.answer({ onUsed, timeoutMs: 3_000 })).toMatchObject({ ok: false });
    expect(used.splice(0)).toMatchObject([{ ...facts, ok: false }, { ...facts, ok: false }]);

    expect(yield* fakeClaudeTurn([reads, "exit 3"]).answer({ onUsed })).toMatchObject({ ok: false, errorSignature: "agent_exit_3" });
    expect(used).toEqual([]);
  }), 20_000);

  // @spec INV-DUR-070
  it.effect("goes by the last count of the conversation it goes on with, also when that turn failed for now", () => Effect.gen(function* () {
    const counted = (costUsd: number, input: number, more: object = {}) => ({
      metadata_json: JSON.stringify({ nativeSessionId: "native-1", conversationTotal: { costUsd, tokens: { input, cacheRead: 0, cacheWrite: 0, output: 0 } }, ...more }),
    });
    const said = { type: "result", result: "Done", total_cost_usd: 0.09, usage: { input_tokens: 100 }, modelUsage: { "claude-sonnet-9": { inputTokens: 400 } } };
    const { answer, posted } = fakeClaudeTurn(["cat > /dev/null", `echo '${JSON.stringify(said)}'`], {
      sessions: [session("s1", "claude-agent-rpc", { native_session_id: "native-1" })],
      messages: [
        message("s1", 1, "user", "Go"),
        message("s1", 2, "assistant", "Ok", counted(0.02, 100)),
        message("s1", 3, "user", "And then?"),
        message("s1", 4, "assistant", "No room now", counted(0.05, 300, { failedForNow: true })),
        message("s1", 5, "user", "Again"),
      ],
    });
    fakeCredential(() => ON_A_KEY);
    expect(yield* answer()).toMatchObject({ ok: true, costMillicents: 4_000 });
    expect(posted.find(({ path }) => path.endsWith("/messages"))?.body).toContain('\\"conversationTotal\\":{\\"costUsd\\":0.09');
  }));

  // @spec INV-WF-090
  it("says what it had cost when the lease was lost while it ran", async () => {
    const mark = join(tempDir(), "priced");
    const { answer } = fakeClaudeTurn(["cat > /dev/null", `echo '{"type":"result","result":"Done","total_cost_usd":0.02}'`, `touch '${mark}'`, "sleep 30"]);
    fakeCredential(() => ON_A_KEY);
    const lost = new AbortController();
    const asking = Effect.runPromise(answer({ signal: lost.signal }));
    await vi.waitFor(() => expect(existsSync(mark)).toBe(true), { timeout: 4_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    lost.abort();
    expect(await asking).toMatchObject({ ok: false, errorSignature: "lease_lost", costMillicents: 2_000 });
  });

  // On the machine's own sign-in it would be another account, address or model than the operator chose.
  it.live("starts no agent whose settings it cannot read, and asks for them again through a short outage", () => Effect.gen(function* () {
    const marker = join(tempDir(), "ran");
    const { answer } = fakeClaudeTurn(["cat > /dev/null", `touch '${marker}'`, `echo '{"type":"result","result":"Done","total_cost_usd":0.02}'`]);
    const answers: Array<() => Response> = [() => new Response("", { status: 403 })];
    interceptFetch((url) => (url.endsWith("/credentials/resolve") ? answers.shift()?.() : undefined));
    const refused = yield* answer();
    expect(refused).toMatchObject({ ok: false, errorSignature: "agent_not_configured" });
    expect(refused.retryable).toBeUndefined();
    expect(existsSync(marker)).toBe(false);

    answers.push(() => new Response("", { status: 503 }), () => Response.json(ON_A_KEY));
    expect(yield* answer()).toMatchObject({ ok: true, costMillicents: 2_000 });
  }));

  it.effect("tells a signed-out agent from one that failed", () => Effect.gen(function* () {
    const { answer } = fakeClaudeTurn(["cat > /dev/null", `echo '{"type":"result","is_error":true,"result":"Not logged in. Please run /login"}'`, "exit 1"]);
    const outcome = yield* answer();
    expect(outcome).toMatchObject({ ok: false, errorSignature: "agent_signed_out" });
    expect(outcome.errorMessage).toContain("Not logged in");
  }));

  // A CLI that reported a usage-limit error but exited 0 counted as a successful turn (the
  // run then moved to passed), and stderr grew without bound into the completion payload.
  it.effect("fails when the provider has no room even though the CLI exits 0, and stderr stays bounded", () => Effect.gen(function* () {
    const { answer, posted } = fakeClaudeTurn([
      "cat > /dev/null",
      `node -e 'process.stderr.write("x".repeat(500000))'`,
      `echo '{"type":"result","is_error":true,"result":"You have hit your usage limit"}'`,
      "exit 0",
    ]);
    const outcome = yield* answer();
    expect(outcome.ok).toBe(false);
    expect(outcome.errorSignature).toMatch(/^provider_rate_limit_/);
    expect((outcome.errorMessage ?? "").length).toBeLessThanOrEqual(8000);
    for (const { path, body } of posted) expect(body.length, path).toBeLessThan(20_000);
  }), 20_000);

  // Claude reports a failed turn as {"type":"result","is_error":true}. The bridge read it as
  // the answer, so an error result from a CLI that exited 0 passed the stage.
  it.effect("fails on an is_error result even when the CLI exits 0", () => Effect.gen(function* () {
    const { answer } = fakeClaudeTurn([
      "cat > /dev/null",
      `echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Tool crashed"}'`,
      "exit 0",
    ]);
    const outcome = yield* answer();
    expect(outcome).toMatchObject({ ok: false, errorSignature: "agent_error_result" });
    expect(outcome.errorMessage).toContain("Tool crashed");
  }), 20_000);

  // The workbench lets an operator send a turn with only an image or video attached: a user
  // message with content_text "" and the attachments in attachments_json. Blank text once
  // counted as nothing to answer, which left the operator's turn unanswered.
  // @spec INV-DISPATCH-018
  it.effect("answers a message that has attachments but no text", () => Effect.gen(function* () {
    const marker = join(tempDir(), "ran");
    const attachments_json = JSON.stringify([{ artifactId: "art_1", mimeType: "image/png", filename: "att_1-ref.png" }]);
    const { answer } = fakeClaudeTurn([`cat > '${marker}'`, `echo '{"type":"result","result":"looked at it"}'`], {
      messages: [message("s1", 1, "user", "", { mode: "resume", attachments_json })],
    });
    expect(yield* answer()).toMatchObject({ ok: true, answer: { text: "looked at it", turn: 9 } });
    expect(readFileSync(marker, "utf8")).toContain("att_1-ref.png");
  }), 20_000);

  it.effect("sends an OpenAI-compatible service the whole conversation at its own address, and nothing when it has none", () => Effect.gen(function* () {
    const { answer, posted } = fakeClaudeTurn([], {
      sessions: [session("s0", "openai-compat"), session("s1", "openai-compat", { parent_session_id: "s0", forked_from_turn: 1 })],
      messages: [
        message("s0", 1, "user", "First question"),
        message("s0", 1, "assistant", "First answer"),
        message("s0", 2, "user", "Asked after the fork"),
        message("s1", 1, "user", "Follow up"),
      ],
    });
    const chats: Array<{ readonly url: string; readonly body: string }> = [];
    let credential: object = { providerId: "openai-compat", authMode: "oauth" };
    fakeCredential(() => credential);
    interceptFetch((url, init) => {
      if (!url.endsWith("/chat/completions")) return undefined;
      chats.push({ url, body: typeof init?.body === "string" ? init.body : "" });
      return new Response('data: {"choices":[{"delta":{"content":"Done"}}]}\n\ndata: [DONE]\n\n');
    });
    expect(yield* answer()).toMatchObject({ ok: false, errorSignature: "agent_not_configured" });
    expect(chats).toEqual([]);

    credential = { providerId: "openai-compat", authMode: "api_key", apiKey: "k", baseUrl: "http://gateway.test/v1" };
    const notAllowed = { perRunMaxMillicents: null, allowedBilledProviders: ["elevenlabs"], runSpentMillicents: 0 };
    expect(yield* answer({ spendLimits: notAllowed })).toMatchObject({ ok: false, errorSignature: "spend_refused:provider-blocked" });
    expect(chats).toEqual([]);

    expect(yield* answer()).toMatchObject({ ok: true });
    expect(chats[0]?.url).toBe("http://gateway.test/v1/chat/completions");
    const { messages } = decodeChat(chats[0]?.body ?? "");
    expect(messages.slice(0, 2)).toEqual([
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
    ]);
    expect(messages).toHaveLength(3);
    expect(messages[2]?.content).toContain("Follow up");
    expect(posted.some(({ path, body }) => path.endsWith("/messages") && body.includes("Done"))).toBe(true);
  }));

  // A step that is tried again asks the whole question again, and the key pays for it again.
  it.effect("is not bought again when a program with a key crashed, whatever it had said by then", () => Effect.gen(function* () {
    const { answer } = fakeClaudeTurn(["cat > /dev/null", "exit 3"]);
    expect(yield* answer()).toMatchObject({ errorSignature: "agent_exit_3", retryable: true });
    fakeCredential(() => ON_A_KEY);
    const onKey = yield* answer();
    expect(onKey.errorSignature).toBe("agent_exit_3");
    expect(onKey.retryable).toBeUndefined();
  }));

  it.live("may be tried again on a key only when nothing had been bought", () => Effect.gen(function* () {
    const { answer } = fakeClaudeTurn([], { sessions: [session("s1", "openai-compat")] });
    let service: () => Response | Promise<Response> = () => new Response("", { status: 503 });
    fakeCredential(() => ({ providerId: "openai-compat", authMode: "api_key", apiKey: "k", baseUrl: "http://gateway.test/v1" }));
    interceptFetch((url) => (url.endsWith("/chat/completions") ? service() : undefined));
    expect(yield* answer()).toMatchObject({ ok: false, retryable: true });
    service = () => new Response('data: {"choices":[{"delta":{"content":"Half of"}}]}\n\n');
    const cutShort = yield* answer();
    expect(cutShort).toMatchObject({ ok: false, errorMessage: "The service stopped in the middle of its answer" });
    expect(cutShort.retryable).toBeUndefined();
    // It was thinking, or about to call a tool: the key pays for that too, though no text came.
    service = () => new Response('data: {"choices":[{"delta":{"reasoning_content":"Hm"}}]}\n\n');
    expect((yield* answer()).retryable).toBeUndefined();
    service = () => new Promise(() => undefined);
    const late = yield* answer({ timeoutMs: 50 });
    expect(late).toMatchObject({ ok: false, errorSignature: "agent_timed_out" });
    expect(late.retryable).toBeUndefined();
  }));
});

describe("a fork of a conversation", () => {
  const startsWith = (native_session_id: string) => session("s_parent", "claude-agent-rpc", { native_session_id, parent_session_id: null });

  // A fork session starts with no native id of its own, and the bridge dropped the native id
  // for fork turns anyway, so "fork from here" started a blank conversation with none of the
  // parent's context.
  it.effect("carries on from its parent's own conversation with the agent", () => Effect.gen(function* () {
    const args = join(tempDir(), "args");
    const { answer } = fakeClaudeTurn(["cat > /dev/null", `echo "$@" > '${args}'`, `echo '{"type":"result","result":"forked"}'`], {
      sessions: [startsWith("claude-parent-native"), session("s_fork", "claude-agent-rpc", { native_session_id: "", parent_session_id: "s_parent" })],
      messages: [
        message("s_parent", 1, "user", "Start"),
        message("s_parent", 2, "assistant", "Ok", { mode: "resume" }),
        message("s_fork", 3, "user", "Try another way", { mode: "fork" }),
      ],
    });
    expect(yield* answer()).toMatchObject({ ok: true });
    expect(readFileSync(args, "utf8")).toContain("--resume=claude-parent-native");
    expect(readFileSync(args, "utf8")).toContain("--fork-session");
  }), 20_000);

  // A native fork copies the parent's whole conversation. Forking from turn 1 of a longer
  // session must not hand the agent the later turns the operator branched away from.
  it.effect("starts fresh when it began at an earlier turn, instead of carrying what came after", () => Effect.gen(function* () {
    const args = join(tempDir(), "args");
    const { answer } = fakeClaudeTurn(["cat > /dev/null", `echo "$@" > '${args}'`, `echo '{"type":"result","result":"ok"}'`], {
      sessions: [startsWith("claude-parent-native"), session("s_fork", "claude-agent-rpc", { native_session_id: "", parent_session_id: "s_parent", forked_from_turn: 1 })],
      messages: [
        message("s_parent", 1, "user", "x"),
        message("s_parent", 2, "assistant", "x", { mode: "resume" }),
        message("s_parent", 3, "user", "x", { mode: "resume" }),
        message("s_parent", 4, "assistant", "x", { mode: "resume" }),
        message("s_fork", 2, "user", "x", { mode: "fork" }),
      ],
    });
    expect(yield* answer()).toMatchObject({ ok: true });
    expect(readFileSync(args, "utf8")).not.toContain("--resume");
    expect(readFileSync(args, "utf8")).not.toContain("--fork-session");
  }), 20_000);
});

/** A line of sh that prints a piece of the answer. */
const writes = (text: string) =>
  `echo '${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } })}'`;

describe("what a turn streams", () => {
  // Each streamed event was posted without waiting for the one before, so a slow request let
  // later deltas land first (garbled text) and a late delta could append to, or reopen, the
  // final "completed" message.
  // @spec INV-DISPATCH-066
  it.effect("lands in order, with the final message last", () => Effect.gen(function* () {
    const { answer, posted } = fakeClaudeTurn(["cat > /dev/null", ...["", "1 ", "2 ", "3 ", "4 ", "5"].map((n) => writes(`line ${n}`))], {}, (path, body) => {
      const line = path.endsWith("/stream-events") && body.includes('"appendDelta":true') ? /line (\d)/.exec(body) : null;
      return line ? 60 - Number(line[1]) * 10 : 0;
    });
    expect(yield* answer()).toMatchObject({ ok: true });
    const events = posted.flatMap(({ path, body }) => (path.endsWith("/stream-events") ? [decodeStreamEvent(body)] : [])).filter(({ itemType }) => itemType === "message_delta");
    expect(events.flatMap(({ appendDelta, detailText }) => (appendDelta === true ? [detailText?.trim()] : []))).toEqual(["line 1", "line 2", "line 3", "line 4", "line 5"]);
    expect(events.at(-1)?.status).toBe("completed");
  }), 20_000);

  // The turn waited for slow stream posts and then posted the final message, transcript and
  // session status even if the lease was lost while it waited.
  // @spec INV-DISPATCH-066
  it.effect("is the last of it when the lease is lost while it drains", () => Effect.gen(function* () {
    const { answer, transcript } = fakeClaudeTurn(["cat > /dev/null", writes("line "), writes("1")], {}, (path, body) =>
      path.endsWith("/stream-events") && body.includes('"appendDelta":true') ? 3000 : 0,
    );
    const ctrl = new AbortController();
    const started = Date.now();
    setTimeout(() => ctrl.abort(), 800);
    expect(yield* answer({ signal: ctrl.signal })).toMatchObject({ ok: false, errorSignature: "lease_lost" });
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(transcript()).toEqual([]);
  }), 20_000);

  // @spec INV-DISPATCH-066
  it("is left behind when it does not arrive, and the answer is stored all the same", async () => {
    const isPiece = (path: string, body: string) => path.endsWith("/stream-events") && body.includes('"appendDelta":true');
    let hung = 0;
    const { answer, posted, transcript } = fakeClaudeTurn(["cat > /dev/null", writes("one "), writes("two "), writes("three")], {}, (path, body) =>
      isPiece(path, body) && (hung += 1) === 1 ? 8_000 : 0,
    );
    expect(await Effect.runPromise(answer())).toMatchObject({ ok: true, answer: { text: "one two three" } });
    expect(transcript().some(({ path, body }) => path.endsWith("/messages") && body.includes("one two three"))).toBe(true);
    // The one that hung lands late, and none after it was ever sent.
    await vi.waitFor(() => expect(posted.some(({ path, body }) => isPiece(path, body))).toBe(true), { timeout: 6_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(hung).toBe(1);
  }, 20_000);
});

describe("what an agent does in a turn", () => {
  const works = `echo '${JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "tool_1", name: "Bash", input: { command: "ls" } }, { type: "tool_use", id: "tool_2", name: "Read", input: { file_path: "notes.md" } }] },
  })}'`;
  const thinks = `echo '${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hm" } } })}'`;
  const oneEnds = `echo '${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool_2", content: "Notes" }] } })}'`;
  /** The last that was posted of each thing, but for the answer. */
  const lastPosted = (posted: ReturnType<typeof fakeClaudeTurn>["posted"]) => {
    const events = posted.flatMap(({ path, body }) => (path.endsWith("/stream-events") ? [decodeStreamEvent(body)] : []));
    // Nothing comes after the final message.
    expect(events.at(-1)).toMatchObject({ itemType: "message_delta", appendDelta: false });
    return [...new Map(events.filter(({ itemType }) => itemType !== "message_delta").map(({ itemId, status, detailText }) => [itemId, [status, detailText]])).values()];
  };

  // An agent that never said how a command ended left it running for ever, also in a turn that was long over.
  // @spec INV-DISPATCH-094
  it.effect("is over when the turn is, whether the agent says so or not", () => Effect.gen(function* () {
    const { answer, posted } = fakeClaudeTurn(["cat > /dev/null", works, thinks, oneEnds, `echo '{"type":"result","result":"Done"}'`]);
    expect(yield* answer()).toMatchObject({ ok: true });
    expect(lastPosted(posted)).toEqual([["completed", undefined], ["completed", "Notes"], ["completed", undefined]]);
  }), 20_000);

  // @spec INV-DISPATCH-094
  it.effect("is said to be cut short when the turn ends badly", () => Effect.gen(function* () {
    const { answer, posted } = fakeClaudeTurn(["cat > /dev/null", works, thinks, oneEnds, "exit 3"]);
    expect(yield* answer()).toMatchObject({ ok: false });
    expect(lastPosted(posted)).toEqual([["failed", "Cut short: the turn ended first."], ["completed", "Notes"], ["completed", undefined]]);
  }), 20_000);
});

describe("a turn whose lease is lost before the CLI starts", () => {
  // The abort listener was added only after the CLI started, so a turn whose lease was
  // already lost still ran the CLI, then posted its assistant message and marked the
  // session failed while the attempt that now owns the run was working on it.
  it.effect("starts nothing and writes nothing", () => Effect.gen(function* () {
    const marker = join(tempDir(), "ran");
    const { answer, transcript } = fakeClaudeTurn(["cat > /dev/null", `touch '${marker}'`, `echo '{"type":"result","result":"hi"}'`]);
    expect(yield* answer({ signal: AbortSignal.abort() })).toMatchObject({ ok: false });
    expect(existsSync(marker)).toBe(false);
    expect(transcript()).toEqual([]);
  }));

  // signal.aborted was checked before the "inProgress" stream event was posted, and the abort
  // listener was added only after the CLI spawned. A lease lost while that post was in flight
  // was missed: the CLI ran the whole turn in its own process group.
  // @spec INV-DISPATCH-015
  it.effect("starts nothing either when that happens while the first event is on its way", () => Effect.gen(function* () {
    const marker = join(tempDir(), "ran");
    const { answer } = fakeClaudeTurn(["cat > /dev/null", `touch '${marker}'`, "sleep 3", `echo '{"type":"result","result":"hi"}'`], {}, (path, body) =>
      path.endsWith("/stream-events") && body.includes('"inProgress"') ? 400 : 0,
    );
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 100);
    const started = Date.now();
    expect(yield* answer({ signal: ctrl.signal })).toMatchObject({ errorSignature: "lease_lost" });
    expect(existsSync(marker)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  }), 20_000);
});
