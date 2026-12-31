/** The tools of a workflow's steps against a real control plane, with small programs for commands and agents. */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { type ClaimSpendLimits, readWorkerQueues, type WorkerQueueSettings } from "@factorify/application/control-plane/worker";
import { memoryNotes, tinyFile } from "@factorify/media-core/testing";
import { fakeClaude as putClaude } from "@factorify/provider-testing";
import { agent, workflow } from "@factorify/sdk";
import { runWorkflow } from "@factorify/sdk/engine";
import { MAX_ENTRY_VALUE_CHARS, type OpenRun, type RunSpendLimit } from "@factorify/sdk/protocol";
import { memoryRun } from "@factorify/sdk/testing";
import { failureOf, fakeR2Config, interceptFetch, must, openFakeR2, run, tempDir } from "@factorify/testing/testing";
import { Effect, Exit, Fiber, Schema, Scope } from "effect";
import { boot, readJson } from "@factorify/control-plane/testing";
import { makeControlPlaneClient } from "./client";
import { machineFolder } from "./machine-share";
import { makeQueueKeeper } from "./queue-keeper";
import { makeOwedSpendStore } from "./owed-spend";
import { SCRATCH_MAX_AGE_MS, sweepStaleScratch } from "./scratch-sweep";
import { makeSpendLedger } from "./spend-ledger";
import { makeStepHost } from "./step-host";
import { askAgent as askAgentOf } from "./step-work";
import { claimedRun, type FakeAnswer, fakeControlPlane, fakeCredential, fakeProgram, node } from "./testing";

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(dirname(folder), { recursive: true, force: true });
});

const Hierarchy = Schema.Struct({
  sessions: Schema.Array(Schema.Struct({ session_id: Schema.String, native_session_id: Schema.NullOr(Schema.String) })),
  agentThread: Schema.Array(Schema.Struct({ session_id: Schema.String, stage_id: Schema.String, role: Schema.String, content_text: Schema.String })),
});

const Enrichments = Schema.Struct({
  enrichments: Schema.Array(Schema.Struct({ enricher_id: Schema.String, artifact_sha256: Schema.String, tags_json: Schema.String, items_json: Schema.String, features_json: Schema.String })),
});

const sha256Hex = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");

let runs = 0;

/** A run that worker w1 holds, and its steps' tools. */
const claimed = (options: { readonly arm?: OpenRun["arm"]; readonly artifactsRoot?: true; readonly r2?: true; readonly attempts?: number; readonly spendLimits?: ClaimSpendLimits; readonly agents?: ReadonlyArray<string>; readonly queues?: WorkerQueueSettings; readonly retryBaseMs?: number; readonly onOwed?: Parameters<typeof makeSpendLedger>[0]; readonly on?: Awaited<ReturnType<typeof boot>> } = {}) => Effect.gen(function* () {
  const { attempts = 2 } = options;
  const plane = options.on ?? (yield* Effect.promise(() => boot()));
  const { srv, base, dir } = plane;
  const runId = `run_host_${process.pid}_${(runs += 1)}`;
  yield* srv.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId, title: `Tea ${runs}`, payloadJson: "{}" }] });
  srv.db.raw
    .prepare(`UPDATE factory_runs SET status = 'running', attempts = ?, leased_by_worker = 'w1', lease_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = ?`)
    .run(attempts, runId);
  const artifactsRoot = join(dir, "artifacts");
  const client = makeControlPlaneClient({ baseUrl: base, bearerToken: "", workerId: "w1" });
  const read = readWorkerQueues(options.queues ?? { agent: 2 });
  if (!read.ok) throw new Error(read.message);
  const clock = { atMs: 0 };
  const queues = makeQueueKeeper(read.queues, { unlimited: options.agents ?? ["agent:claude", "agent:claude-b", "agent:openai-compat"], clock: () => clock.atMs });
  const ledger = makeSpendLedger(options.onOwed);
  const abort = new AbortController();
  const host = makeStepHost({
    run: { ...claimedRun(runId), factory_id: "example-editorial", attempts },
    client,
    runtime: { ...(options.artifactsRoot ? { artifactsRoot } : {}), ...(options.r2 ? { r2: fakeR2Config } : {}) },
    queues,
    signal: abort.signal,
    spendLimits: options.spendLimits,
    ledger,
    onPlaced: () => undefined,
    retryBaseMs: options.retryBaseMs ?? 1000,
  });
  const open: OpenRun = { workflow: { name: "tea", version: 1 }, title: "Tea", input: {}, arm: options.arm ?? {}, passMark: 80, finished: [] };
  const costs: Array<readonly [string, number, string | undefined]> = [];
  const sessions = new Map<string, string>();
  const step = (name: string, runSpentMillicents = 0, needs: ReadonlyArray<string> = [], spendLimit?: RunSpendLimit) => Effect.gen(function* () {
    const tools = yield* host.tools({
      name,
      needs,
      run: open,
      runSpentMillicents,
      spendLimit,
      feedback: undefined,
      notes: memoryNotes(),
      report: {
        addCost: ({ millicents, providerId }) => Effect.sync(() => void costs.push([name, millicents, providerId])),
        setSession: (id) => Effect.sync(() => void sessions.set(name, id)),
      },
    });
    folders.push(tools.folder);
    return tools;
  });
  return { plane, srv, base, dir, runId, client, ledger, abort, host, queues, clock, step, costs, sessions, thread: () => readJson(fetch(`${base}/v1/runs/${runId}/hierarchy`), Hierarchy) };
});

/** A `claude` that takes a while, then answers with the question it was given, in a conversation of its own. */
const fakeClaude = (script = `printf '{"type":"result","session_id":"native-%s","result":"Answer to: %s"}\\n' "$$" "$q"`, models?: Parameters<typeof putClaude>[2]): string => {
  const bin = tempDir();
  putClaude(bin, ["q=$(cat)", `printf '%s\\n' "$*" >> "${bin}/calls"`, "sleep 0.2", script], models);
  vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
  return join(bin, "calls");
};

// @spec INV-DISPATCH-017
it.effect("keeps the folder of a run whose next step has begun, however long the run waited before it", () => Effect.gen(function* () {
  const { step } = yield* claimed();
  const { folder } = yield* step("draft");
  const sweep = () => sweepStaleScratch([dirname(dirname(folder))], SCRATCH_MAX_AGE_MS, Date.now());
  const waited = () => {
    const eightDaysAgo = Date.now() / 1000 - 8 * 86_400;
    for (const path of [folder, dirname(folder)]) utimesSync(path, eightDaysAgo, eightDaysAgo);
  };
  waited();
  expect((yield* step("publish")).folder).toBe(folder);
  expect(sweep()).toEqual([]);
  expect(existsSync(folder)).toBe(true);
  waited();
  expect(sweep()).toEqual([dirname(folder)]);
}));

describe("asking an agent", { timeout: 30_000 }, () => {
  // Both steps looked for the latest message of the whole run, so each could answer the other's question.
  it.effect("keeps the questions of steps that run at the same time apart, in conversations of their own", () => Effect.gen(function* () {
    fakeClaude();
    const { step, sessions, thread, costs } = yield* claimed();
    const names = ["draft-1", "draft-2", "draft-3", "draft-4"];
    const answers = yield* Effect.forEach(names, (name) => Effect.flatMap(step(name), ({ askAgent }) => askAgent({ instanceId: "claude", prompt: `Write ${name}` })), { concurrency: "unbounded" });
    expect(answers.map(({ text }) => text)).toEqual(names.map((name) => `Answer to: Write ${name}`));
    const { agentThread, sessions: rows } = yield* Effect.promise(() => thread());
    for (const name of names) {
      const own = agentThread.filter(({ stage_id }) => stage_id === name);
      expect(own.map(({ role, content_text }) => [role, content_text])).toEqual([
        ["user", `Write ${name}`],
        ["assistant", `Answer to: Write ${name}`],
      ]);
      expect(new Set(own.map(({ session_id }) => session_id))).toEqual(new Set([sessions.get(name)]));
    }
    expect(new Set(rows.map(({ native_session_id }) => native_session_id)).size).toBe(names.length);
    expect(costs.map(([, millicents, providerId]) => [millicents, providerId])).toEqual(names.map(() => [0, "claude"]));
  }));

  it.effect("holds an agent to the schema of the answer, and none to one that was not given", () => Effect.gen(function* () {
    const calls = fakeClaude();
    const { step } = yield* claimed();
    const { askAgent } = yield* step("facts");
    yield* askAgent({ instanceId: "claude", prompt: "Which city?", answerSchema: { type: "object", properties: { city: { type: "string" } } } });
    yield* askAgent({ instanceId: "claude", prompt: "Write" });
    const [first, second] = readFileSync(calls, "utf8").trim().split("\n");
    expect(first).toContain('{"type":"object","properties":{"city":{"type":"string"}}}');
    expect(second).not.toContain("json-schema");
  }));

  it.effect("gives each question of one step its own conversation, even at the same time", () => Effect.gen(function* () {
    fakeClaude();
    const { step } = yield* claimed();
    const { askAgent } = yield* step("research");
    const answers = yield* Effect.forEach(["one", "two"], (prompt) => askAgent({ instanceId: "claude", prompt }), { concurrency: "unbounded" });
    expect(answers.map(({ text }) => text)).toEqual(["Answer to: one", "Answer to: two"]);
    expect(new Set(answers.map(({ thread }) => thread.sessionId)).size).toBe(2);
  }));

  // @spec INV-DISPATCH-018
  it.effect("answers an operator who wrote to the step instead, once, and carries on that conversation", () => Effect.gen(function* () {
    const calls = fakeClaude();
    const { step, client, runId, thread } = yield* claimed();
    const say = (stageId: string, contentText: string) =>
      client.postAgentMessage(runId, { sessionId: `ops-${stageId}`, stageId, role: "user", contentText });
    yield* client.upsertSession({ sessionId: "ops-draft", runId, stageId: "draft", protocol: "claude-agent-rpc", providerId: "claude", nativeSessionId: "native-before", status: "active" });
    yield* say("draft", "Make it shorter");
    const other = yield* step("title");
    const { askAgent } = yield* step("draft");
    const [title, first, second] = yield* Effect.all([
      other.askAgent({ instanceId: "claude", prompt: "Write the title" }),
      askAgent({ instanceId: "claude", prompt: "Write the draft" }),
      askAgent({ instanceId: "claude", prompt: "Write the summary" }),
    ], { concurrency: "unbounded" });
    expect(title.text).toBe("Answer to: Write the title");
    expect([first, second].filter(({ text }) => text === "Answer to: Make it shorter").map(({ thread }) => thread)).toMatchObject([{ sessionId: "ops-draft", turn: 1 }]);
    expect((yield* askAgent({ instanceId: "claude", prompt: "Write it again" })).text).toBe("Answer to: Write it again");
    expect(readFileSync(calls, "utf8").match(/native-before/g)).toHaveLength(1);
    expect((yield* Effect.promise(() => thread())).agentThread.filter(({ session_id }) => session_id === "ops-draft").map(({ role }) => role)).toEqual(["user", "assistant"]);
  }));

  /** An operator's messages, two of them with a file, that wait in a conversation the agent has as "native-before", or does not have. */
  const wroteAgain = ({ client, runId, srv }: Pick<Effect.Success<ReturnType<typeof claimed>>, "client" | "runId" | "srv">, native: string) => Effect.gen(function* () {
    yield* client.upsertSession({ sessionId: "ops", runId, stageId: "draft", protocol: "claude-agent-rpc", providerId: "claude", nativeSessionId: native, status: "active" });
    const say = (role: "user" | "assistant", contentText: string) => client.postAgentMessage(runId, { sessionId: "ops", stageId: "draft", role, contentText });
    const attach = (turn: number, text: string, filename: string) =>
      srv.db.raw.prepare("UPDATE agent_messages SET content_text = ?, attachments_json = ? WHERE session_id = 'ops' AND turn_index = ?").run(text, JSON.stringify([{ filename }]), turn);
    yield* say("user", "Write about tea");
    yield* say("assistant", "Tea is nice");
    for (const text of ["Use metric units", "A picture", "And make it shorter"]) yield* say("user", text);
    attach(2, "Use metric units", "units.png");
    attach(3, "", "cup.png");
  });

  // Both show in the conversation, and the first one counted as answered though the agent never saw it.
  // @spec INV-DISPATCH-062, INV-DISPATCH-018
  it.effect.each([
    ["one it still has", "native-before", /--resume=native-before/],
    ["one it is told of", "ops", /^(?!.*--resume)/],
  ] as const)("answers everything an operator wrote since the last answer, in order and each once: a conversation the agent has, %s", ([, native, args]) => Effect.gen(function* () {
    const calls = fakeClaude(`printf '%s' "$q" | tr '\n' ' ' > "\${0%/*}/asked"; echo '{"type":"result","session_id":"n","result":"Done"}'`);
    const claim = yield* claimed();
    yield* wroteAgain(claim, native);
    const { thread } = yield* (yield* claim.step("draft")).askAgent({ instanceId: "claude", prompt: "Write the draft" });
    expect(thread).toMatchObject({ sessionId: "ops", turn: 5 });
    expect(readFileSync(calls, "utf8")).toMatch(args);
    const asked = readFileSync(join(dirname(calls), "asked"), "utf8");
    expect(asked).toMatch(/Use metric units .*units\.png.*cup\.png.*And make it shorter$/);
    expect(asked.match(/metric/g)).toHaveLength(1);
    expect(asked.match(/shorter/g)).toHaveLength(1);
    expect(asked.includes("Tea is nice")).toBe(native === "ops");
  }));

  // The error was stored like an answer, so the step asked its own question when it was tried again.
  // @spec INV-DISPATCH-062
  it.effect("answers an operator when the step is tried again after a turn that failed for now", () => Effect.gen(function* () {
    fakeClaude(`printf '{"type":"result","is_error":true,"result":"Claude AI usage limit reached"}\n'`);
    const claim = yield* claimed();
    yield* claim.client.postAgentMessage(claim.runId, { sessionId: "ops", stageId: "draft", role: "user", contentText: "Make it shorter" });
    const { askAgent } = yield* claim.step("draft");
    const ask = () => askAgent({ instanceId: "claude", prompt: "Write the draft" });
    expect(yield* Effect.flip(ask())).toMatchObject({ signature: "provider_rate_limit_claude", retryable: true });
    fakeClaude();
    expect((yield* ask()).text).toBe("Answer to: Make it shorter");
    expect((yield* ask()).text).toBe("Answer to: Write the draft");
  }));

  // The other question's answer came last, so the operator's message was no longer looked for.
  // @spec INV-DISPATCH-062
  it.effect("answers an operator whose agent had no room while the step asked another one", () => Effect.gen(function* () {
    fakeClaude();
    const { step, client, runId } = yield* claimed();
    const say = (sessionId: string, role: "user" | "assistant", contentText: string, metadataJson?: string) =>
      client.postAgentMessage(runId, { sessionId, stageId: "draft", role, contentText, ...(metadataJson ? { metadataJson } : {}) });
    yield* say("ops", "user", "Make it shorter");
    yield* say("other", "user", "Write a title", JSON.stringify({ askedBy: "factory" }));
    yield* say("ops", "assistant", "Claude AI usage limit reached", JSON.stringify({ failedForNow: true }));
    yield* say("other", "assistant", "A title");
    const { askAgent } = yield* step("draft");
    const answers = yield* Effect.forEach(["Write the draft", "Write a title"], (prompt) => askAgent({ instanceId: "claude", prompt }), { concurrency: "unbounded" });
    expect(answers.filter(({ thread }) => thread.sessionId === "ops").map(({ text }) => text)).toEqual(["Answer to: Make it shorter"]);
    expect((yield* askAgent({ instanceId: "claude", prompt: "Write it again" })).text).toBe("Answer to: Write it again");
  }));

  // It was only part of the step's own question, which an operator's message takes the place of.
  // @spec INV-WF-085
  it.effect("tells an agent that answers an operator that an earlier try was cut off", () => Effect.gen(function* () {
    fakeClaude(`printf '{"type":"result","session_id":"n","result":"%s"}\\n' "$(printf '%s' "$q" | tr '\\n' ' ')"`);
    const { step, client, runId } = yield* claimed();
    yield* client.postAgentMessage(runId, { sessionId: "ops", stageId: "draft", role: "user", contentText: "Send it to Ann" });
    const { askAgent } = yield* step("draft");
    const ask = () => askAgent({ instanceId: "claude", prompt: "Write the draft. It was cut off.", cutOff: "It was cut off." });
    expect((yield* ask()).text).toBe("Send it to Ann  It was cut off.");
    expect((yield* ask()).text).toBe("Write the draft. It was cut off.");
  }));

  it.effect("asks anew what an earlier attempt asked and never had answered", () => Effect.gen(function* () {
    fakeClaude();
    const { step, client, runId } = yield* claimed();
    yield* client.postAgentMessage(runId, { sessionId: "old", stageId: "draft", role: "user", contentText: "Old question", metadataJson: JSON.stringify({ askedBy: "factory" }) });
    expect((yield* (yield* step("draft")).askAgent({ instanceId: "claude", prompt: "New question" })).text).toBe("Answer to: New question");
  }));

  it.effect("runs the model and settings it is told, whatever the arm says, and answers with those it used", () => Effect.gen(function* () {
    const calls = fakeClaude(`echo '{"type":"result","session_id":"n","result":"Done"}'`, [
      { value: "opus", displayName: "Opus", description: "", supportedEffortLevels: ["low", "high"] },
    ]);
    const { step } = yield* claimed({ arm: { provider: "codex", model: "arm-model" } });
    const { askAgent } = yield* step("draft");
    const { thread } = yield* askAgent({ agent: "writer", instanceId: "claude", model: "opus", reasoning: "high", prompt: "one" });
    expect(thread).toEqual({ agent: "writer", instanceId: "claude", model: "opus", reasoning: "high", sessionId: thread.sessionId, turn: 1 });
    expect(readFileSync(calls, "utf8")).toMatch(/opus.*--effort high|--effort high.*opus/);
    expect((yield* askAgent({ instanceId: "claude", prompt: "two" })).thread).toMatchObject({ model: "sonnet" });
    expect(yield* Effect.flip(askAgent({ instanceId: "claude", model: "opus", reasoning: "max", prompt: "three" }))).toMatchObject({ signature: "agent_setting_unsupported" });
  }));

  it.effect("sends the run to a worker that has the agent when this one has not", () => Effect.gen(function* () {
    const calls = fakeClaude();
    const { step } = yield* claimed({ agents: ["agent:codex"] });
    expect(yield* Effect.flip((yield* step("draft")).askAgent({ instanceId: "claude", prompt: "one" }))).toMatchObject({ signature: "agent_unavailable", needs: ["agent:claude"] });
    expect(existsSync(calls)).toBe(false);
  }));

  // A step names one of several sign-ins to the same agent, each a provider of its own.
  it.effect("asks the instance a step names, with that instance's own home, and no other when it cannot be read", () => Effect.gen(function* () {
    const home = tempDir();
    fakeClaude(`printf '{"type":"result","result":"%s"}\\n' "$CLAUDE_CONFIG_DIR"`);
    const { step, base, costs } = yield* claimed();
    const added = yield* Effect.promise(() => fetch(`${base}/v1/providers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "claude-b", displayName: "Claude B", protocol: "claude-agent-rpc", homePath: home }),
    }));
    expect(added.status).toBe(201);
    expect(yield* (yield* step("draft")).askAgent({ instanceId: "claude-b", prompt: "one" })).toMatchObject({ text: home, thread: { instanceId: "claude-b" } });
    expect(costs).toEqual([["draft", 0, "claude-b"]]);
  }));

  // Which names are kept back is proved for every agent in packages/providers/testing.
  it.effect("runs on the worker's own sign-in: neither it nor a command sees the worker's secrets", () => Effect.gen(function* () {
    vi.stubEnv("FACTORIFY_WORKER_TOKEN", "a-secret");
    vi.stubEnv("ELEVENLABS_API_KEY", "a-secret");
    vi.stubEnv("FACTORIFY_TEST_VISIBLE", "yes");
    const print = `printf '{"type":"result","result":"%s"}\\n' "$(env | cut -d= -f1 | tr '\\n' ' ')"`;
    fakeClaude(print);
    const { step } = yield* claimed();
    const { askAgent, runCommand } = yield* step("draft");
    const { text } = yield* askAgent({ instanceId: "claude", prompt: "one" });
    for (const names of [text, yield* runCommand({ command: node(`console.log(Object.keys(process.env).join(" "))`) })]) {
      expect(names).toContain("FACTORIFY_TEST_VISIBLE");
      expect(names).not.toMatch(/FACTORIFY_WORKER_TOKEN|ELEVENLABS_API_KEY|ANTHROPIC_/);
    }
  }));

  // @spec INV-WF-103
  it.effect("tells an agent and a command whether their step has the GPU, and where this machine's workers share it", () => Effect.gen(function* () {
    // As when the worker was itself started by something that had the GPU.
    vi.stubEnv("FACTORIFY_HOLDS_GPU", "1");
    fakeClaude(`printf '{"type":"result","result":"%s"}\\n' "$FACTORIFY_HOLDS_GPU $FACTORIFY_MACHINE_DIR"`);
    const { step } = yield* claimed({ queues: { agent: 2, film: { slots: 1, resource: "gpu" }, render: 1 } });
    const told = (...needs: ReadonlyArray<string>) => Effect.gen(function* () {
      const { askAgent, runCommand } = yield* step("draft", 0, needs);
      const { text } = yield* askAgent({ instanceId: "claude", prompt: "one" });
      const printed = yield* runCommand({ command: ["/bin/sh", "-c", 'echo "$FACTORIFY_HOLDS_GPU $FACTORIFY_MACHINE_DIR"'] });
      return [text.trim(), printed];
    });
    expect(yield* told("agent:claude", "film")).toEqual([`1 ${machineFolder()}`, `1 ${machineFolder()}`]);
    expect(yield* told("agent:claude", "render")).toEqual([machineFolder(), machineFolder()]);
  }));

  // An unreadable conversation was once taken for one without a waiting message, so the operator who wrote it got no answer.
  it.live("does not start an agent when it cannot read what the operator wrote", () => Effect.gen(function* () {
    const calls = fakeClaude();
    const ask = (answer: FakeAnswer) => Effect.gen(function* () {
      const cp = yield* Effect.promise(() => fakeControlPlane((operation, body) => (operation === "messages" && body === null ? answer : undefined)));
      return yield* askAgentOf(
        {
          run: { ...claimedRun("run_a"), attempts: 1 },
          stageId: "draft",
          holdsGpu: false,
          folder: tempDir(),
          client: makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "", workerId: "w1" }),
          runtime: {},
          signal: new AbortController().signal,
          retryBaseMs: 1,
        },
        { prompt: "one", provider: "claude", sessionId: "s1", spendLimits: undefined, answering: new Set() },
      );
    });
    const [busy, refused, misshapen] = yield* Effect.all([ask({ status: 503 }), ask({ status: 403 }), ask({ body: { sessions: [] } })], { concurrency: "unbounded" });
    expect(busy).toMatchObject({ ok: false, failure: { errorSignature: "agent_session_unavailable", retryable: true } });
    expect(refused).toMatchObject({ ok: false, failure: { errorSignature: "agent_session_unavailable", retryable: false } });
    expect(misshapen).toMatchObject({ ok: false, failure: { errorSignature: "agent_session_unavailable", retryable: true } });
    expect(misshapen.ok ? "" : misshapen.failure.errorMessage).toContain("the answer is not as declared");
    expect(existsSync(calls)).toBe(false);
  }), 20_000);

  it.effect("says when a provider has no room, so that the step can be tried again", () => Effect.gen(function* () {
    fakeClaude(`printf '{"type":"result","is_error":true,"result":"Claude AI usage limit reached"}\\n'`);
    const { step } = yield* claimed();
    expect(yield* Effect.flip((yield* step("draft")).askAgent({ instanceId: "claude", prompt: "one" }))).toMatchObject({ signature: "provider_rate_limit_claude", retryable: true });
  }));

  it.effect("says whether a failed turn may work later, as the agent's provider does", () => Effect.gen(function* () {
    fakeClaude("echo 'Out of memory' >&2; exit 3");
    const { step } = yield* claimed();
    const { askAgent } = yield* step("draft");
    expect(yield* Effect.flip(askAgent({ instanceId: "claude", prompt: "one" }))).toMatchObject({ signature: "agent_exit_3", retryable: true });
    fakeClaude("echo 'Not logged in. Please run /login' >&2; exit 1");
    const signedOut = yield* Effect.flip(askAgent({ instanceId: "claude", prompt: "two" }));
    expect(signedOut.signature).toBe("agent_signed_out");
    expect(signedOut.retryable).toBeUndefined();
  }));

  // @spec INV-WF-036
  it.effect("gives the queues in use less when a provider has no room, and no others", () => Effect.gen(function* () {
    fakeClaude(`printf '{"type":"result","is_error":true,"result":"Claude AI usage limit reached"}\\n'`);
    const { step, host, queues, clock } = yield* claimed({ queues: { agent: 4, editor: 4 } });
    const { askAgent } = yield* step("draft");
    yield* Effect.gen(function* () {
      yield* host.takeRoom(["agent:claude"], { wait: true });
      yield* Effect.scoped(host.takeRoom(["editor"], { wait: true }));
      yield* Effect.flip(askAgent({ instanceId: "claude", prompt: "one" }));
    }).pipe(Effect.scoped);
    queues.look({ ramFreeGb: 64, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0 });
    expect(queues.limit()).toBe(4);
    yield* Effect.gen(function* () {
      const editor = yield* Scope.make();
      yield* host.takeRoom(["editor"], { wait: true }).pipe(Scope.provide(editor));
      yield* host.takeRoom(["agent:claude"], { wait: true });
      yield* Scope.close(editor, Exit.void);
      yield* Effect.flip(askAgent({ instanceId: "claude", prompt: "two" }));
    }).pipe(Effect.scoped);
    clock.atMs = 24 * 3600 * 1000;
    queues.look({ ramFreeGb: 64, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0 });
    // The queue for agents went from 4 to 2 and then to 1, and the other is as it was.
    expect(queues.limit()).toBe(3);
  }));

  it.effect("refuses a paid agent when the run had spent its limit before this step", () => Effect.gen(function* () {
    const { step } = yield* claimed({ spendLimits: { perRunMaxMillicents: 300, allowedBilledProviders: [], runSpentMillicents: 0 } });
    const { askAgent } = yield* step("draft", 300);
    expect((yield* Effect.flip(askAgent({ instanceId: "openai-compat", prompt: "one" }))).signature).toMatch(/^spend_refused:/);
  }));

  it.effect("refuses a paid agent once the run's steps have spent its limit, reported or not", () => Effect.gen(function* () {
    const { step } = yield* claimed({ spendLimits: { perRunMaxMillicents: 300, allowedBilledProviders: [], runSpentMillicents: 0 } });
    const { runCommand, addCost } = yield* step("voice");
    const spend = (millicents: number) => runCommand({ command: node(`process.stdout.write(JSON.stringify({costMillicents:${millicents}}))`) });
    const ask = Effect.flip(Effect.flatMap(step("draft"), ({ askAgent }) => askAgent({ instanceId: "openai-compat", prompt: "one" })));
    yield* spend(100);
    yield* addCost({ millicents: 50 });
    expect(yield* ask).toMatchObject({ signature: "agent_not_configured" });
    yield* spend(150);
    expect((yield* ask).signature).toMatch(/^spend_refused:/);
  }));

  // @spec INV-DISPATCH-070
  // The control plane has taken what "voice" cost, and says so when "draft" starts, before the worker reads its answer to "voice".
  it.effect("counts what a step cost once when another step starts before the worker hears that the cost was taken", () => Effect.gen(function* () {
    const { step, ledger } = yield* claimed({ spendLimits: { perRunMaxMillicents: 300, allowedBilledProviders: [], runSpentMillicents: 0 } });
    const { addCost } = yield* step("voice");
    yield* addCost({ millicents: 200 });
    const { askAgent } = yield* step("draft", 200);
    // It gets as far as its settings.
    const ask = () => Effect.map(Effect.flip(askAgent({ instanceId: "openai-compat", prompt: "one" })), (found) => expect(found).toMatchObject({ signature: "agent_not_configured" }));
    yield* ask();
    // As workflow-run does once finishStep is answered.
    ledger.settle("voice", 200);
    yield* ask();
    expect(ledger.total()).toBe(200);
  }));

  // @spec INV-DISPATCH-031
  it("refuses a paid agent for today once the day's cap leaves the run nothing, by what was said last and also without a cap of its own", async () => {
    const { step } = await Effect.runPromise(claimed());
    const ask = async (name: string, spendLimit?: RunSpendLimit) => failureOf((await Effect.runPromise(step(name, 90, [], spendLimit))).askAgent({ instanceId: "openai-compat", prompt: "one" }));
    // It gets as far as its settings.
    expect(await ask("one", { cap: "daily", millicents: 91 })).toMatchObject({ signature: "agent_not_configured" });
    expect(await ask("two", { cap: "daily", millicents: 90 })).toMatchObject({ signature: "spend_refused:daily", retryable: true });
    expect(await ask("three", { cap: "queue", millicents: 90 })).toMatchObject({ signature: "spend_refused:queue", retryable: true });
    const own = await ask("four", { cap: "per-run", millicents: 90 });
    expect(own).toMatchObject({ signature: "spend_refused:per-run" });
    expect(own.retryable).toBeUndefined();
    // The cap was raised.
    expect(await ask("five")).toMatchObject({ signature: "agent_not_configured" });
  });

  // @spec INV-DISPATCH-073
  it.effect.each([
    ["its key pays and a cap is on", { apiKey: "k" }, "daily", 1, "spend_refused:unpriced"],
    // Nothing is to be kept, or nobody is billed for a service that needs no key.
    ["no cap is on", { apiKey: "k" }, undefined, 3, undefined],
    ["it has no key", {}, "daily", 3, undefined],
  ] as const)("asks a provider that names no price again or not: %s", ([, key, cap, asked, refusal]) => Effect.gen(function* () {
    const elsewhere = globalThis.fetch;
    let bought = 0;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input);
      if (pathname.endsWith("/chat/completions")) {
        bought += 1;
        // As OpenAI and most services that speak its protocol answer: tokens, and no price.
        return Promise.resolve(new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}],"usage":{"total_tokens":900000}}\n\ndata: [DONE]\n\n'));
      }
      return pathname.endsWith("/credentials/resolve")
        ? Promise.resolve(Response.json({ providerId: "openai-compat", authMode: "api_key", baseUrl: "http://gateway.test/v1", ...key }))
        : elsewhere(input, init);
    });
    const { step } = yield* claimed({ spendLimits: { perRunMaxMillicents: null, allowedBilledProviders: ["openai-compat"], runSpentMillicents: 0 } });
    const limit = cap && { cap, millicents: 100 };
    const ends = [];
    // Also when another step asks.
    for (const name of ["one", "two", "three"]) {
      const { askAgent } = yield* step(name, 0, [], limit);
      ends.push(yield* Effect.result(askAgent({ instanceId: "openai-compat", prompt: name, model: "m" })));
    }
    expect(bought).toBe(asked);
    const last = ends.at(-1);
    expect(last?._tag === "Failure" ? last.failure.signature : undefined).toBe(refusal);
    if (last?._tag !== "Failure") return;
    expect(last.failure.message).toContain("openai-compat");
    expect(last.failure.retryable).toBeUndefined();
  }));

  it.effect("owes less once a step corrects an estimate it had noted", () => Effect.gen(function* () {
    const { step, ledger, costs } = yield* claimed();
    const { addCost } = yield* step("voice");
    yield* addCost({ millicents: 100, providerId: "voice" });
    yield* addCost({ millicents: -30 });
    expect(costs).toEqual([["voice", 100, "voice"], ["voice", -30, undefined]]);
    expect(ledger.owed()).toEqual([{ step: "voice", costMillicents: 70, providerId: "voice" }]);
  }));

  it.effect("refuses a paid agent that the operator's list of providers leaves out, and asks one that costs nothing", () => Effect.gen(function* () {
    fakeClaude();
    const { step } = yield* claimed({ spendLimits: { perRunMaxMillicents: null, allowedBilledProviders: ["elevenlabs"], runSpentMillicents: 0 } });
    const { askAgent } = yield* step("draft");
    expect(yield* Effect.flip(askAgent({ instanceId: "openai-compat", prompt: "one" }))).toMatchObject({ signature: "spend_refused:provider-blocked" });
    expect(yield* askAgent({ instanceId: "claude", prompt: "two" })).toMatchObject({ text: "Answer to: two" });
  }));

  // @spec INV-DISPATCH-016, INV-DUR-071
  it.live.each([
    ["api_key", 2_000],
    // Its own sign-in pays, so nobody is billed. What the answer is worth is told all the same.
    ["oauth", 0],
  ] as const)("still owes what the agent had said it cost, and what it used, when the step is interrupted: %s", ([authMode, costMillicents]) => Effect.gen(function* () {
    const mark = join(tempDir(), "priced");
    fakeClaude(`printf '{"type":"result","result":"Done","total_cost_usd":0.02}\\n'; touch "${mark}"; sleep 5`);
    fakeCredential(() => ({ providerId: "claude", authMode, apiKey: "a-test-key" }));
    const { step, ledger } = yield* claimed();
    const asking = yield* Effect.forkChild((yield* step("draft")).askAgent({ instanceId: "claude", prompt: "one" }), { startImmediately: true });
    yield* Effect.promise(() => vi.waitFor(() => expect(existsSync(mark)).toBe(true), { timeout: 4_000 }));
    yield* Effect.sleep(100);
    yield* Fiber.interrupt(asking);
    expect(ledger.owed()).toMatchObject([{ step: "draft", costMillicents, providerId: "claude", usage: [{ providerId: "claude", authMode, ok: false, listPriceMillicents: 2_000 }] }]);
    expect(ledger.total()).toBe(costMillicents);
  }));

  // What a key has paid for is not bought twice, whichever of the two limits ends the question.
  // @spec INV-WF-080
  it.effect.each([
    ["the question's own limit", { timeoutSec: 1 }],
    ["the step's timeout", { timeout: "1 second" } as const],
  ] as const)("does not ask an agent that a key pays for again after %s", ([, limit]) => Effect.gen(function* () {
    fakeClaude("sleep 5");
    const elsewhere = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
      new URL(input instanceof Request ? input.url : input).pathname.endsWith("/credentials/resolve")
        ? Promise.resolve(Response.json({ providerId: "claude", authMode: "api_key", apiKey: "a-test-key" }))
        : elsewhere(input, init),
    );
    const { host } = yield* claimed();
    const flow = workflow("article", { version: 1, input: Schema.Null }, () => agent("draft", { instanceId: "claude", prompt: "Write", ...limit }));
    const memory = memoryRun({ workflow: flow, input: null });
    expect(yield* runWorkflow(flow, { journal: memory.claim(), host })).toMatchObject({ status: "failed" });
  }));

  /** A `pi` with a key, which prices each message on its own, and leaves the turn open unless it settles. */
  const pricedPi = (...then: ReadonlyArray<string>) => {
    const bin = tempDir();
    const costs = (total: number) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done" }], usage: { totalTokens: 1, cost: { total } } } });
    fakeProgram(bin, "pi", [`echo '${costs(0.0003)}'`, `echo '${costs(0.00012)}'`, ...then]);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    fakeCredential(() => ({ providerId: "pi", authMode: "api_key", apiKey: "a-test-key" }));
  };

  // @spec INV-WF-090
  it.effect("keeps on disk what an agent says it cost while it works, and reports it once when the step is interrupted", () => Effect.gen(function* () {
    pricedPi("sleep 30");
    const kept = () => makeOwedSpendStore("http://cp.test", `host-${process.pid}`).kept().flatMap(({ owed }) => owed);
    const { step, ledger, costs, runId } = yield* claimed({
      agents: ["agent:pi"],
      onOwed: (owed) => makeOwedSpendStore("http://cp.test", `host-${process.pid}`).keep({ runId: "run_priced", attempt: 2, owed }),
    });
    const asking = yield* Effect.forkChild((yield* step("draft")).askAgent({ instanceId: "pi", prompt: "one" }), { startImmediately: true });
    const priced = { step: "draft", costMillicents: 42, providerId: "pi" };
    // As a worker finds it that starts after this one was killed.
    yield* Effect.promise(() => vi.waitFor(() => expect(kept(), runId).toEqual([priced]), { timeout: 8_000 }));
    expect(costs).toEqual([]);
    yield* Fiber.interrupt(asking);
    expect(costs).toEqual([["draft", 42, "pi"]]);
    expect(ledger.owed()).toMatchObject([{ ...priced, usage: [{ providerId: "pi", authMode: "api_key", ok: false, listPriceMillicents: 42 }] }]);
    ledger.settle("draft", 42);
    expect(kept()).toEqual([]);
  }));

  // @spec INV-WF-090
  it.effect("counts what an agent said while it worked once, also when its turn ends", () => Effect.gen(function* () {
    pricedPi(`echo '{"type":"agent_settled","aborted":false}'`);
    const { step, ledger, costs } = yield* claimed({ agents: ["agent:pi"] });
    expect((yield* (yield* step("draft")).askAgent({ instanceId: "pi", prompt: "one" })).text).toBe("Done");
    expect(costs).toEqual([["draft", 42, "pi"]]);
    expect(ledger.total()).toBe(42);
  }));

  it.live("stops the agent, and writes nothing more, once the step is interrupted", () => Effect.gen(function* () {
    const mark = join(tempDir(), "late");
    fakeClaude(`sleep 5; touch "${mark}"`);
    const { step, thread } = yield* claimed();
    const asking = yield* Effect.forkChild((yield* step("draft")).askAgent({ instanceId: "claude", prompt: "one" }), { startImmediately: true });
    yield* Effect.promise(() => vi.waitFor(async () => expect((await thread()).agentThread).toHaveLength(1)));
    yield* Effect.sleep(100);
    yield* Fiber.interrupt(asking);
    expect((yield* Effect.promise(() => thread())).agentThread).toHaveLength(1);
    expect(existsSync(mark)).toBe(false);
  }));
});

// @spec INV-DISPATCH-017
it.effect("gives every step of a run one folder, which no other run shares", () => Effect.gen(function* () {
  const one = yield* claimed();
  const other = yield* claimed();
  const { runCommand, folder } = yield* one.step("write");
  yield* runCommand({ command: node(`fs.writeFileSync("draft.md","# Tea")`) });
  const later = yield* one.step("read");
  expect(yield* later.runCommand({ command: node(`process.stdout.write(fs.readFileSync("draft.md","utf8"))`) })).toBe("# Tea");
  expect(later.folder).toBe(folder);
  expect((yield* other.step("read")).folder).not.toBe(folder);
}));

describe("carrying on a conversation", { timeout: 30_000 }, () => {
  const Said = Schema.fromJsonString(Schema.Struct({ args: Schema.String, asked: Schema.String }));
  /** A `claude` that gives each conversation an id of its own. Answers with what it was asked so far, and how it was started. */
  const talking = (script = "") => {
    const bin = tempDir();
    const said = join(bin, "said");
    writeFileSync(
      join(bin, "claude.cjs"),
      `const fs=require("node:fs"),args=process.argv.slice(2).join(" ");
       const asked=fs.readFileSync(0,"utf8").trim();
       fs.appendFileSync(${JSON.stringify(said)},JSON.stringify({args,asked})+"\\n");
       const n=fs.readFileSync(${JSON.stringify(said)},"utf8").trim().split("\\n").length;
       ${script}
       console.log(JSON.stringify({type:"result",session_id:"native-"+n,result:"Answer "+n}));`,
    );
    putClaude(bin, [`exec '${process.execPath}' '${join(bin, "claude.cjs")}' "$@"`]);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    return () => readFileSync(said, "utf8").trim().split("\n").map((line) => Schema.decodeSync(Said)(line));
  };
  const ask = { instanceId: "claude" };
  const agy = { instanceId: "agy" };
  /** An `agy`, which cannot copy a conversation. Answers with how each call of it was asked. */
  const callsOfAgy = () => {
    const bin = tempDir();
    fakeProgram(bin, "agy", [
      `printf '%s' "$*" > "${bin}/call-$$"`,
      `echo '{"event":"result","result":{"conversation_id":"native-agy","response":"Done"}}'`,
    ]);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    const howAsked = (call: string) => (call.includes("--conversation native-agy") ? "goes on" : call.includes("<your-answer>") ? "is told" : "is new");
    return () => readdirSync(bin).filter((name) => name.startsWith("call-")).map((name) => howAsked(readFileSync(join(bin, name), "utf8"))).sort();
  };
  /** An operator writes to the agent after its answer, and the agent answers that too. */
  const writeAfter = ({ client, runId }: Effect.Success<ReturnType<typeof claimed>>, sessionId: string) => Effect.gen(function* () {
    yield* client.postAgentMessage(runId, { sessionId, stageId: "draft", role: "user", contentText: "Make it a poem" });
    yield* client.postAgentMessage(runId, { sessionId, stageId: "draft", role: "assistant", contentText: "A poem" });
  });

  // @spec INV-WF-035
  it.effect("asks a copy of the agent's own conversation, so that two steps can carry on from one answer", () => Effect.gen(function* () {
    const said = talking();
    const { step, thread: transcript } = yield* claimed();
    const { thread } = yield* (yield* step("draft")).askAgent({ ...ask, prompt: "Write" });
    const [shorter, longer] = yield* Effect.all([
      (yield* step("shorter")).askAgent({ ...ask, prompt: "Shorten it", thread }),
      (yield* step("longer")).askAgent({ ...ask, prompt: "Lengthen it", thread }),
    ], { concurrency: "unbounded" });
    expect(new Set([thread, shorter.thread, longer.thread].map(({ sessionId }) => sessionId)).size).toBe(3);
    const [first, ...rest] = said();
    expect(first?.args).not.toContain("--resume");
    for (const { args, asked } of rest) {
      expect(args).toContain("--resume=native-1");
      expect(args).toContain("--fork-session");
      expect(asked).toMatch(/^(Shorten|Lengthen) it$/);
    }
    yield* (yield* step("again")).askAgent({ ...ask, prompt: "Once more", thread: shorter.thread });
    expect(said().at(-1)?.args).toMatch(/--resume=native-[23]/);
    // Its transcript is only what is new; what came before is its parent's.
    const { agentThread } = yield* Effect.promise(() => transcript());
    expect(agentThread.filter(({ session_id }) => session_id === shorter.thread.sessionId).map(({ content_text }) => content_text)[0]).toBe("Shorten it");
  }));

  // @spec INV-DISPATCH-060
  it.live("still finds the agent's own conversation when the control plane's reply to a message was lost", () => Effect.gen(function* () {
    const said = talking();
    const { step, thread: transcript, srv } = yield* claimed();
    const elsewhere = globalThis.fetch;
    const lost: Array<string> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const response = await elsewhere(input, init);
      const { pathname } = new URL(input instanceof Request ? input.url : input);
      if (init?.method !== "POST" || !pathname.endsWith("/messages")) return response;
      const role = /"role":"(\w+)"/.exec(typeof init.body === "string" ? init.body : "")?.[1] ?? "";
      // The first reply to the question, and to the answer.
      if (lost.includes(role)) return response;
      lost.push(role);
      throw new Error("socket hang up");
    });
    const { thread } = yield* (yield* step("draft")).askAgent({ ...ask, prompt: "Write" });
    expect(lost).toEqual(["user", "assistant"]);
    expect((yield* Effect.promise(() => transcript())).agentThread.map(({ role, content_text }) => [role, content_text])).toEqual([["user", "Write"], ["assistant", "Answer 1"]]);
    expect(srv.db.raw.prepare("SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'agent_message_recorded'").get()).toEqual({ n: 2 });
    yield* (yield* step("fix")).askAgent({ ...ask, prompt: "Fix it", thread });
    expect(said().at(-1)?.args).toContain("--resume=native-1");
  }));

  /** An agent that a key pays for, and a control plane that gives these answers to the agent's own messages before it takes one. */
  const answersRefused = (statuses: ReadonlyArray<number>, onAnswer: () => void = () => undefined) => {
    const left = [...statuses];
    const sent = { answers: 0 };
    fakeCredential(() => ({ providerId: "claude", authMode: "api_key", apiKey: "a-test-key" }));
    interceptFetch((url, init) => {
      if (init?.method !== "POST" || !url.endsWith("/messages") || !(typeof init.body === "string" && init.body.includes('"role":"assistant"'))) return undefined;
      sent.answers += 1;
      onAnswer();
      const status = left.shift();
      return status === undefined ? undefined : Response.json({ error: { code: "x", message: "Not taken" } }, { status });
    });
    return sent;
  };
  const priced = 'console.log(JSON.stringify({type:"result",session_id:"native-"+n,result:"Answer "+n,total_cost_usd:0.02}));process.exit(0);';

  /** Counts as Claude Code does: a conversation that is carried on, or copied, goes on from what it had come to. */
  const counting = `const kept=(id)=>require("node:path").join(__dirname,"count-"+id),from=/--resume=(\\S+)/.exec(args)?.[1];
    const turns=1+(from?Number(fs.readFileSync(kept(from),"utf8")):0);
    fs.writeFileSync(kept("native-"+n),String(turns));
    const modelUsage={"claude-sonnet-9":{inputTokens:100*turns,outputTokens:20*turns}};
    console.log(JSON.stringify({type:"result",session_id:"native-"+n,result:"Answer "+n,total_cost_usd:0.02*turns,usage:{input_tokens:100,output_tokens:20},modelUsage}));
    process.exit(0);`;

  // Each step that carried a conversation on was billed for all the steps before it as well.
  // @spec INV-DUR-070
  it.effect("bills a step for what it added to the conversation it carries on, and not for what came before", () => Effect.gen(function* () {
    const said = talking(counting);
    const { step, costs } = yield* claimed();
    answersRefused([]);
    const { thread } = yield* (yield* step("draft")).askAgent({ ...ask, prompt: "Write" });
    const shorter = yield* (yield* step("shorten")).askAgent({ ...ask, prompt: "Shorten it", thread });
    yield* (yield* step("fix")).askAgent({ ...ask, prompt: "Fix it", thread: shorter.thread });
    expect(said().map(({ args }) => /--resume=(\S+)/.exec(args)?.[1])).toEqual([undefined, "native-1", "native-2"]);
    expect(costs).toEqual([["draft", 2_000, "claude"], ["shorten", 2_000, "claude"], ["fix", 2_000, "claude"]]);
  }));

  // An older worker did not keep the count with its answer.
  // @spec INV-DUR-070
  it.effect("books no cost that it cannot tell from that of the steps before, and buys nothing more under a cap", () => Effect.gen(function* () {
    talking(counting);
    const { step, costs, srv } = yield* claimed({ spendLimits: { perRunMaxMillicents: 100_000, allowedBilledProviders: ["claude"], runSpentMillicents: 0 } });
    answersRefused([]);
    const { thread } = yield* (yield* step("draft")).askAgent({ ...ask, prompt: "Write" });
    srv.db.raw.exec("UPDATE agent_messages SET metadata_json = json_remove(metadata_json, '$.conversationTotal')");
    yield* (yield* step("shorten")).askAgent({ ...ask, prompt: "Shorten it", thread });
    expect(costs).toEqual([["draft", 2_000, "claude"], ["shorten", 0, "claude"]]);
    expect(yield* Effect.flip((yield* step("fix")).askAgent({ ...ask, prompt: "Fix it", thread }))).toMatchObject({ signature: "spend_refused:unpriced" });
  }));

  // The step was saved as finished, with a conversation that no later step could find.
  // @spec INV-DISPATCH-061
  it.live("keeps trying to store an answer for as long as the step's outcome is tried", () => Effect.gen(function* () {
    const said = talking(priced);
    const { step } = yield* claimed({ retryBaseMs: 1 });
    const sent = answersRefused([503, 503, 503, 503, 503, 503]);
    const { thread } = yield* (yield* step("draft")).askAgent({ ...ask, prompt: "Write" });
    expect(sent.answers).toBe(7);
    yield* (yield* step("fix")).askAgent({ ...ask, prompt: "Fix it", thread });
    expect(said().at(-1)?.args).toContain("--resume=native-1");
  }));

  // @spec INV-DISPATCH-061
  it.live.each([
    ["cannot be reached, so the step may be tried again", 503, { sent: 11, retryable: true }],
    ["refuses it for good, so another try would only be paid for too", 413, { sent: 1, retryable: undefined }],
  ] as const)("does not finish a step whose answer is not stored, and says what it cost: the control plane %s", ([, status, expected]) => Effect.gen(function* () {
    talking(priced);
    const { step, costs, sessions } = yield* claimed({ retryBaseMs: 1 });
    const sent = answersRefused(Array.from({ length: 20 }, () => status));
    const refused = yield* Effect.flip((yield* step("draft")).askAgent({ ...ask, prompt: "Write" }));
    expect(refused.signature).toBe("agent_session_unavailable");
    expect({ sent: sent.answers, retryable: refused.retryable }).toEqual(expected);
    expect(costs).toEqual([["draft", 2_000, "claude"]]);
    expect([...sessions]).toEqual([]);
  }));

  // @spec INV-DISPATCH-061
  it.effect("reports what a turn cost whose answer came after the lease had moved on, and stores nothing of it", () => Effect.gen(function* () {
    talking(priced);
    const { step, costs, srv, runId, thread: transcript } = yield* claimed({ retryBaseMs: 1 });
    answersRefused([], () => srv.db.raw.prepare("UPDATE factory_runs SET leased_by_worker = 'w2' WHERE id = ?").run(runId));
    expect(yield* Effect.flip((yield* step("draft")).askAgent({ ...ask, prompt: "Write" }))).toMatchObject({ signature: "lease_lost" });
    expect(costs).toEqual([["draft", 2_000, "claude"]]);
    expect((yield* Effect.promise(() => transcript())).agentThread.map(({ role }) => role)).toEqual(["user"]);
  }));

  // An operator can write while the agent works, and the answer then comes after that message.
  // @spec INV-DISPATCH-061
  it.effect("carries on from the answer itself when an operator wrote while the agent worked", () => Effect.gen(function* () {
    talking("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,500);");
    const { step, client, runId, sessions, thread: transcript } = yield* claimed();
    const asking = run((yield* step("draft")).askAgent({ ...ask, prompt: "Write" }));
    yield* Effect.promise(() => vi.waitFor(async () => expect((await transcript()).agentThread).toHaveLength(1)));
    const sessionId = must((yield* Effect.promise(() => transcript())).agentThread[0], "the question").session_id;
    yield* client.postAgentMessage(runId, { sessionId, stageId: "draft", role: "user", contentText: "Shorter, please" });
    const { thread } = yield* Effect.promise(() => asking);
    expect(sessions.get("draft")).toBe(sessionId);
    expect(thread.turn).toBe(2);
    expect((yield* (yield* step("fix")).askAgent({ ...ask, prompt: "Fix it", thread })).text).toBe("Answer 2");
  }));

  // @spec INV-WF-035
  it.effect("tells the agent what was said when its folder, and so its conversation, is gone", () => Effect.gen(function* () {
    const said = talking();
    const { step } = yield* claimed();
    const draft = yield* step("draft");
    const first = yield* draft.askAgent({ ...ask, prompt: "Write" });
    const second = yield* draft.askAgent({ ...ask, prompt: "Shorten it", thread: first.thread });
    // Moved and not removed, so that the new folder cannot be given the old one's number.
    renameSync(draft.folder, `${draft.folder}-old`);
    folders.push(`${draft.folder}-old`);
    const { text } = yield* (yield* step("fix")).askAgent({ ...ask, prompt: "Fix the end", thread: second.thread });
    expect(text).toBe("Answer 3");
    const { args = "", asked = "" } = said().at(-1) ?? {};
    expect(args).not.toContain("--resume");
    expect(asked).toMatch(/<question>\nWrite\n.*<your-answer>\nAnswer 1\n.*<question>\nShorten it\n.*<your-answer>\nAnswer 2\n.*Fix the end$/s);
  }));

  // @spec INV-WF-035
  it.effect("leaves out what was said after the thread's answer", () => Effect.gen(function* () {
    const said = talking();
    const held = yield* claimed();
    const { thread } = yield* (yield* held.step("draft")).askAgent({ ...ask, prompt: "Write" });
    yield* writeAfter(held, thread.sessionId);
    yield* (yield* held.step("fix")).askAgent({ ...ask, prompt: "Fix it", thread });
    const { args = "", asked = "" } = said().at(-1) ?? {};
    expect(args).not.toContain("--resume");
    expect(asked).toContain("Answer 1");
    expect(asked).not.toContain("poem");
  }));

  // @spec INV-WF-035
  it.effect("leaves it out with an agent that cannot copy the conversation, too, which goes on in no other", () => Effect.gen(function* () {
    const calls = callsOfAgy();
    const held = yield* claimed({ agents: ["agent:agy"] });
    const { thread } = yield* (yield* held.step("draft")).askAgent({ ...agy, prompt: "Write" });
    yield* writeAfter(held, thread.sessionId);
    yield* (yield* held.step("fix")).askAgent({ ...agy, prompt: "Fix it", thread });
    expect(calls()).toEqual(["is new", "is told"]);
  }));

  // @spec INV-WF-035
  it.effect("goes on in the same conversation with an agent that cannot copy it, for one step only", () => Effect.gen(function* () {
    const calls = callsOfAgy();
    const { step } = yield* claimed({ agents: ["agent:agy"] });
    const { thread } = yield* (yield* step("draft")).askAgent({ ...agy, prompt: "Write" });
    const branches = yield* Effect.forEach(["one", "two"], (name) => Effect.flatMap(step(name), ({ askAgent }) => Effect.map(askAgent({ ...agy, prompt: `Make ${name}`, thread }), (answer) => answer.thread)), { concurrency: "unbounded" });
    expect(branches.filter(({ sessionId }) => sessionId === thread.sessionId)).toMatchObject([{ turn: 3 }]);
    expect(calls()).toEqual(["goes on", "is new", "is told"]);
  }));

  // @spec INV-WF-165
  it.effect("tells another provider what was said, also one of the same kind, which has its conversations elsewhere", () => Effect.gen(function* () {
    const said = talking();
    const calls = callsOfAgy();
    const { step, base } = yield* claimed({ agents: ["agent:claude", "agent:claude-b", "agent:agy"] });
    yield* Effect.promise(() => fetch(`${base}/v1/providers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "claude-b", displayName: "Claude B", protocol: "claude-agent-rpc", homePath: tempDir() }),
    }));
    const { thread } = yield* (yield* step("draft")).askAgent({ ...ask, prompt: "Write" });
    const { thread: carriedOn } = yield* (yield* step("fix")).askAgent({ instanceId: "claude-b", prompt: "Fix it", thread });
    expect(carriedOn).toMatchObject({ instanceId: "claude-b" });
    expect(said().at(-1)?.args).not.toContain("--resume");
    expect(said().at(-1)?.asked).toContain("Answer 1");
    yield* (yield* step("end")).askAgent({ ...agy, prompt: "End it", thread: carriedOn });
    expect(calls()).toEqual(["is told"]);
  }));

  // @spec INV-WF-165
  it.effect("has a fallback answer when a provider says that it has no room, and the next question goes on with that one", () => Effect.gen(function* () {
    fakeClaude(`printf '{"type":"result","is_error":true,"result":"Claude AI usage limit reached"}\\n'`);
    const calls = callsOfAgy();
    const { host } = yield* claimed({ agents: ["agent:claude", "agent:agy"] });
    const flow = workflow("story", { version: 1, input: Schema.Null }, () => Effect.gen(function* () {
      const { thread } = yield* agent("draft", { instanceId: "claude", model: "opus", fallbacks: [{ instanceId: "agy" }], prompt: "Write" });
      return (yield* agent("fix", { thread, prompt: "Fix it" })).thread;
    }));
    const memory = memoryRun({ workflow: flow, input: null });
    const standsInFor = { instanceId: "claude", model: "opus", because: "provider_rate_limit_claude" };
    expect(yield* runWorkflow(flow, { journal: memory.claim(), host })).toMatchObject({ status: "completed" });
    expect(memory.outcome()).toMatchObject({ ok: true, value: { instanceId: "agy", standsInFor } });
    expect(calls()).toEqual(["goes on", "is new"]);
  }));

  // @spec INV-WF-169
  it.effect.each([{ isOn: true }, { isOn: false }])("passes over a provider down to its own reserve for a fallback with room, without starting it, while pacing is on: $isOn", ({ isOn }) => Effect.gen(function* () {
    const claudeCalls = fakeClaude();
    const calls = callsOfAgy();
    const { host, client, base } = yield* claimed({ agents: ["agent:claude", "agent:agy"] });
    // Claude has a reserve of its own. By the one for all, 6% would be enough to go on with.
    const put = (path: string, body: object) =>
      Effect.promise(async () => expect((await fetch(`${base}${path}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(200));
    yield* put("/v1/bandits/pacing", { enabled: isOn, reserveFloorPct: 5 });
    yield* put("/v1/providers/claude", { reserveFloorPct: 20 });
    yield* client.updateOAuthFlow({
      workerId: "w1",
      providerLimits: [
        { providerId: "claude", limits: [{ name: "Weekly", periodMinutes: 10_080, remainingPct: 6, resetsAt: "2099-01-01T00:00:00.000Z" }] },
        { providerId: "agy", limits: [{ name: "Weekly", periodMinutes: 10_080, remainingPct: 56, resetsAt: "2099-01-01T00:00:00.000Z", models: { label: "Gemini", words: ["gemini"], isUsual: true } }] },
      ],
    });
    const flow = workflow("story", { version: 1, input: Schema.Null }, () =>
      Effect.map(
        agent("draft", { instanceId: "claude", model: "opus", fallbacks: [{ instanceId: "agy", model: "gemini-4-neon-high" }], prompt: "Write" }),
        ({ thread }) => thread,
      ),
    );
    const memory = memoryRun({ workflow: flow, input: null });
    const standsInFor = { instanceId: "claude", model: "opus", because: "provider_reserve_claude" };
    expect(yield* runWorkflow(flow, { journal: memory.claim(), host })).toMatchObject({ status: "completed" });
    if (!isOn) {
      expect(memory.outcome()).toMatchObject({ ok: true, value: { instanceId: "claude" } });
      return expect(existsSync(claudeCalls)).toBe(true);
    }
    expect(memory.outcome()).toMatchObject({ ok: true, value: { instanceId: "agy", standsInFor } });
    expect(existsSync(claudeCalls)).toBe(false);
    expect(calls()).toEqual(["is new"]);
  }));

  // @spec INV-WF-171
  it.effect("asks nobody while only a reserve is left that is to be kept, though there is no fallback", () => Effect.gen(function* () {
    const claudeCalls = fakeClaude();
    const { host, client, base } = yield* claimed({ agents: ["agent:claude"] });
    const put = (path: string, body: object) =>
      Effect.promise(async () => expect((await fetch(`${base}${path}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(200));
    yield* put("/v1/bandits/pacing", { enabled: true, reserveFloorPct: 5 });
    yield* put("/v1/providers/claude", { reserveFloorPct: 60, stopAtReserve: true });
    yield* client.updateOAuthFlow({
      workerId: "w1",
      providerLimits: [{ providerId: "claude", limits: [{ name: "Weekly", periodMinutes: 10_080, remainingPct: 59, resetsAt: "2099-01-01T00:00:00.000Z" }] }],
    });
    const flow = workflow("story", { version: 1, input: Schema.Null }, () => Effect.map(agent("draft", { instanceId: "claude", model: "opus", prompt: "Write" }), ({ value }) => value));
    const memory = memoryRun({ workflow: flow, input: null });
    expect(yield* runWorkflow(flow, { journal: memory.claim(), host })).toMatchObject({ end: "released", reason: "retry" });
    expect(existsSync(claudeCalls)).toBe(false);
  }));

  it.effect("starts anew when the agent has removed the conversation itself", () => Effect.gen(function* () {
    const said = talking(`if(args.includes("--resume")){console.error("No conversation found");process.exit(1)}`);
    const { step } = yield* claimed();
    const { thread } = yield* (yield* step("draft")).askAgent({ ...ask, prompt: "Write" });
    expect((yield* (yield* step("fix")).askAgent({ ...ask, prompt: "Fix it", thread })).text).toBe("Answer 3");
    expect(said().map(({ args }) => args.includes("--resume"))).toEqual([false, true, false]);
    expect(said().at(-1)?.asked).toContain("Answer 1");
  }));

  it.effect("refuses a thread that is not one of the run's", () => Effect.gen(function* () {
    talking();
    const { step } = yield* claimed();
    const thread = { ...ask, sessionId: "elsewhere", turn: 1 };
    expect(yield* Effect.flip((yield* step("fix")).askAgent({ ...ask, prompt: "Fix it", thread }))).toMatchObject({ signature: "agent_thread_missing" });
  }));
});

describe("a conversation that outlasts its run", { timeout: 30_000 }, () => {
  /** A `claude` whose conversations are kept by their folder, as the real one's are. It answers with how it went on, and how much it was told. */
  const keeping = () => {
    const bin = tempDir();
    const folder = tempDir();
    writeFileSync(
      join(bin, "claude.cjs"),
      `const fs=require("node:fs"),args=process.argv.slice(2).join(" ");
       const asked=fs.readFileSync(0,"utf8").trim(),from=/--resume=(\\S+)/.exec(args)?.[1];
       const kept=(id)=>require("node:path").join(process.cwd(),id);
       if(from&&!fs.existsSync(kept(from))){console.error("No conversation found");process.exit(1)}
       const id=from??"native-"+process.pid;
       fs.appendFileSync(kept(id),asked+"\\n");
       if(asked.includes("break off")){console.log(JSON.stringify({type:"system",subtype:"init",session_id:id}));process.exit(1)}
       console.log(JSON.stringify({type:"result",session_id:id,result:(args.includes("--fork-session")?"copied ":"")+fs.readFileSync(kept(id),"utf8")}));`,
    );
    putClaude(bin, [`exec '${process.execPath}' '${join(bin, "claude.cjs")}' "$@"`]);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    return folder;
  };
  const ask = { instanceId: "claude" };

  // @spec INV-WF-130
  it.effect("goes on in one conversation of the agent's own, in its own folder, from question to question and from run to run", () => Effect.gen(function* () {
    const folder = keeping();
    const first = yield* claimed();
    const look = (of: Effect.Success<ReturnType<typeof claimed>>, name: string, prompt: string, goesOnFrom?: string) =>
      Effect.flatMap(of.step(name), ({ askAgent }) => Effect.map(askAgent({ ...ask, prompt, standing: { folder, goesOnFrom } }), ({ text }) => text));
    expect(yield* look(first, "look-1", "One")).toBe("One");
    expect(yield* look(first, "look-2", "Two")).toBe("One\nTwo");
    const second = yield* claimed({ on: first.plane });
    expect(yield* look(second, "look-1", "Three", first.runId)).toBe("One\nTwo\nThree");
    expect(yield* look(second, "look-2", "Four", first.runId)).toBe("One\nTwo\nThree\nFour");
    // Each run shows what was said in it, and no more.
    const { agentThread, sessions } = yield* Effect.promise(() => second.thread());
    expect(agentThread.filter(({ role }) => role === "user").map(({ content_text }) => content_text)).toEqual(["Three", "Four"]);
    expect(sessions).toHaveLength(1);
    expect(second.sessions.get("look-2")).toBe(second.sessions.get("look-1"));
  }));

  // @spec INV-WF-130
  it.effect("goes on also after a question that was broken off, and one that was never asked", () => Effect.gen(function* () {
    const folder = keeping();
    const first = yield* claimed();
    const standing = { folder };
    expect(yield* Effect.flip((yield* first.step("look-1")).askAgent({ ...ask, prompt: "One, then break off", standing }))).toBeDefined();
    const second = yield* claimed({ on: first.plane });
    const { text } = yield* (yield* second.step("look-1")).askAgent({ ...ask, prompt: "Two", standing: { folder, goesOnFrom: first.runId } });
    expect(text).toBe("One, then break off\nTwo");
    const third = yield* claimed({ on: first.plane });
    expect((yield* (yield* third.step("look-1")).askAgent({ ...ask, prompt: "Three", standing: { folder, goesOnFrom: "run_removed" } })).text).toBe("Three");
  }));

  // @spec INV-WF-130
  it.effect("is told of, as far as the end of it that fits, when the agent no longer has it", () => Effect.gen(function* () {
    const folder = keeping();
    const first = yield* claimed();
    const long = "w".repeat(60_000);
    for (const [name, prompt] of [["look-1", `Oldest ${long}`], ["look-2", "Newest"]] as const) {
      yield* (yield* first.step(name)).askAgent({ ...ask, prompt, standing: { folder } });
    }
    for (const kept of readdirSync(folder)) rmSync(join(folder, kept));
    const second = yield* claimed({ on: first.plane });
    const { text } = yield* (yield* second.step("look-1")).askAgent({ ...ask, prompt: "And now?", standing: { folder, goesOnFrom: first.runId } });
    expect(text).toContain("You are carrying on an earlier conversation");
    expect(text).toContain("Newest");
    expect(text).toContain("And now?");
    expect(text.length).toBeLessThan(140_000);
  }));

  // @spec INV-WF-130
  it.effect("is told of all of it that fits, and not only of what was said in the run before", () => Effect.gen(function* () {
    const folder = keeping();
    const first = yield* claimed();
    let goesOnFrom: string | undefined;
    const look = (of: Effect.Success<ReturnType<typeof claimed>>, prompt: string) => Effect.gen(function* () {
      const { text } = yield* (yield* of.step("look-1")).askAgent({ ...ask, prompt, standing: { folder, goesOnFrom } });
      goesOnFrom = of.runId;
      return text;
    });
    yield* look(first, "One");
    for (const prompt of ["Two", "Three"]) yield* look(yield* claimed({ on: first.plane }), prompt);
    for (const kept of readdirSync(folder)) rmSync(join(folder, kept));
    const text = yield* look(yield* claimed({ on: first.plane }), "Four");
    expect(text.match(/(?<=<question>\n)\w+/g)).toEqual(["One", "Two", "Three"]);
  }));

  it.effect("is left alone by an operator's messages to the step, which its next question does not answer", () => Effect.gen(function* () {
    const folder = keeping();
    const { step, client, runId } = yield* claimed();
    const standing = { folder };
    const { thread } = yield* (yield* step("look-1")).askAgent({ ...ask, prompt: "One", standing });
    yield* client.postAgentMessage(runId, { sessionId: thread.sessionId, stageId: "look-1", role: "user", contentText: "Make it a poem" });
    expect((yield* (yield* step("look-1")).askAgent({ ...ask, prompt: "Two", standing })).text).toBe("One\nTwo");
  }));
});

describe("running a command", () => {
  it.effect("tells it whose work it is, and counts what it says it spent", () => Effect.gen(function* () {
    const { step, runId, costs, ledger } = yield* claimed();
    const { runCommand } = yield* step("voice/1");
    const output = yield* runCommand({
      command: node(
        `const {FACTORIFY_RUN_ID:run,FACTORIFY_STAGE_ID:stage,FACTORIFY_ATTEMPT:attempt}=process.env;process.stdout.write(JSON.stringify({run,stage,attempt,heard:fs.readFileSync(0,"utf8"),costMillicents:250,providerId:"voice"}))`,
      ),
      stdin: "hello",
    });
    expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(output)).toMatchObject({ run: runId, stage: "voice/1", attempt: "2", heard: "hello" });
    expect(costs).toEqual([["voice/1", 250, "voice"]]);
    expect(ledger.total()).toBe(250);
  }));

  // @spec INV-WF-104
  it.effect("may be tried again after exit 75, and not after any other failure", () => Effect.gen(function* () {
    const { step, costs } = yield* claimed();
    const { runCommand } = yield* step("make");
    expect(yield* Effect.flip(runCommand({ command: node(`process.exit(75)`) }))).toMatchObject({ signature: "command_exit_75", retryable: true });
    const refused = yield* Effect.flip(runCommand({ command: node(`process.stdout.write(JSON.stringify({costMillicents:7}));process.stderr.write("no paper");process.exit(3)`) }));
    // It cost what it cost.
    expect(costs).toEqual([["make", 7, undefined]]);
    expect(refused).toMatchObject({ signature: "command_exit_3" });
    expect(refused.message).toContain("no paper");
    expect(refused.retryable).toBeUndefined();
    // Stopped by the same signal as one that something else ended, it would take as long again.
    const late = yield* Effect.flip(runCommand({ command: node(`setInterval(()=>{},1000)`), timeoutSec: 0.3 }));
    expect([late.signature, late.retryable]).toEqual(["command_timeout", undefined]);
    // @spec INV-DISPATCH-116
    const hung = (spends?: string) => Effect.flip(runCommand({ command: node(`process.stdout.write("half");setInterval(()=>{},1000)`), hungAfterSec: 1, spends }));
    const { signature, retryable, message } = yield* hung();
    expect([signature, retryable]).toEqual(["command_hung", true]);
    expect(message).toContain("was stopped because it had hung: for 1s it had printed nothing and computed nothing. half");
    expect((yield* hung("elevenlabs")).retryable).toBeUndefined();
    const silent = yield* Effect.flip(runCommand({ command: node(`process.exit(3)`) }));
    expect(silent.message).toMatch(/: it ended with 3 and did not say why$/);
  }));

  // Such as the system, when memory runs out, or systemd, when it stops everything at once.
  // @spec INV-WF-104
  it.effect("may be tried again when something else ended it, unless it buys something", () => Effect.gen(function* () {
    const { step } = yield* claimed();
    const { runCommand } = yield* step("make");
    const endedBy = (signal: string, spends?: string) => Effect.flip(runCommand({ command: node(`process.stderr.write("half way");process.kill(process.pid,"${signal}");setInterval(()=>{},1000)`), spends }));
    const killed = yield* endedBy("SIGKILL");
    expect(killed).toMatchObject({ signature: "command_exit_137", retryable: true });
    expect(killed.message).toMatch(/node was ended by SIGKILL\. half way$/);
    expect(yield* endedBy("SIGTERM")).toMatchObject({ signature: "command_exit_143", retryable: true });
    // A shell says it with its exit code when a program of its script was ended so.
    expect(yield* Effect.flip(runCommand({ command: ["sh", "-c", "exit 137"] }))).toMatchObject({ message: "sh was ended by SIGKILL.", retryable: true });
    // It broke by itself, and would again.
    expect((yield* endedBy("SIGSEGV")).retryable).toBeUndefined();
    // It may have paid already.
    expect((yield* endedBy("SIGKILL", "voice")).retryable).toBeUndefined();
    const saidItsCost = node(`process.stdout.write('{"costMillicents":250}',()=>process.kill(process.pid,"SIGKILL"));setInterval(()=>{},1000)`);
    expect((yield* Effect.flip(runCommand({ command: saidItsCost }))).retryable).toBeUndefined();
  }));

  // @spec INV-WF-096
  it.effect("counts what it spent also when it printed too much to keep", () => Effect.gen(function* () {
    const { step, costs } = yield* claimed();
    const { runCommand } = yield* step("voice");
    const talkative = runCommand({ command: node(`process.stdout.write(JSON.stringify({costMillicents:250,providerId:"voice",words:"a".repeat(${MAX_ENTRY_VALUE_CHARS + 1})}))`) });
    expect(yield* Effect.flip(talkative)).toMatchObject({ signature: "output_too_long" });
    expect(costs).toEqual([["voice", 250, "voice"]]);
  }));

  // @spec INV-WF-095
  it.effect("keeps what it answered when its cost is no number, and counts a part of a millicent as a whole one", () => Effect.gen(function* () {
    const { step, costs } = yield* claimed();
    const { runCommand } = yield* step("voice");
    const say = (cost: string) => runCommand({ command: node(`process.stdout.write('{"costMillicents":${cost},"providerId":"voice"}')`) });
    expect(yield* say("null")).toContain("null");
    expect(yield* say('"250"')).toContain("250");
    expect(yield* say("-3")).toContain("-3");
    yield* say("12.2");
    expect(costs.filter(([, millicents]) => millicents !== 0)).toEqual([["voice", 13, "voice"]]);
  }));

  // @spec INV-WF-097
  it.effect("is not started when it spends and the run may buy nothing more there, and is when it spends nothing", () => Effect.gen(function* () {
    const { step, costs } = yield* claimed({ spendLimits: { perRunMaxMillicents: 300, allowedBilledProviders: ["voice"], runSpentMillicents: 0 } });
    const { runCommand } = yield* step("buy", 299);
    const buy = (spends: string | undefined) => runCommand({ command: node(`process.stdout.write(JSON.stringify({costMillicents:250}))`), spends });
    expect(yield* Effect.flip(buy("film"))).toMatchObject({ signature: "spend_refused:provider-blocked" });
    expect(costs).toEqual([]);
    yield* buy("voice");
    // It named nobody itself.
    expect(costs).toEqual([["buy", 250, "voice"]]);
    expect(yield* Effect.flip(buy("voice"))).toMatchObject({ signature: "spend_refused:per-run" });
    expect(costs).toHaveLength(1);
    // Such as ffmpeg, which has to go on at the limit.
    expect(yield* runCommand({ command: node(`console.log("made")`) })).toBe("made");
  }));

  it.live("is stopped with its step, and what it had spent is still owed", () => Effect.gen(function* () {
    const { step, ledger } = yield* claimed();
    const { runCommand, folder } = yield* step("voice");
    const running = yield* Effect.forkChild(
      runCommand({ command: node(`process.stdout.write(JSON.stringify({costMillicents:90,providerId:"voice"}));fs.writeFileSync("up","");setInterval(()=>{},1000)`) }), { startImmediately: true },
    );
    yield* Effect.promise(() => vi.waitFor(() => expect(existsSync(join(folder, "up"))).toBe(true), { timeout: 4_000 }));
    yield* Effect.sleep(50);
    yield* Fiber.interrupt(running);
    expect(ledger.owed()).toEqual([{ step: "voice", costMillicents: 90, providerId: "voice" }]);
  }));
});

describe("publishing a file", { timeout: 30_000 }, () => {
  // @spec INV-WF-033
  it("sends it through the control plane when the worker has nowhere of its own, and it is served at once", async () => {
    const { step, base, runId } = await Effect.runPromise(claimed());
    const one = await Effect.runPromise(step("clip/1"));
    const two = await Effect.runPromise(step("clip-1"));
    mkdirSync(join(one.folder, "out"), { recursive: true });
    writeFileSync(join(one.folder, "out", "final cut.mp4"), "one");
    writeFileSync(join(one.folder, "final cut.mp4"), "two");
    // Both would be called clip-1-final-cut.mp4.
    const [first, second] = await Promise.all([run(one.publishFile("out/final cut.mp4")), run(two.publishFile("final cut.mp4"))]);
    expect(first).toMatchObject({ mimeType: "video/mp4", bytes: 3 });
    expect(first.uri).not.toBe(second.uri);
    for (const [artifact, content] of [[first, "one"], [second, "two"]] as const) {
      const name = must(artifact.uri.split("/").at(-1), "a file name");
      expect(await (await fetch(`${base}/v1/artifacts/${runId}/${name}`)).text()).toBe(content);
    }
    expect(await run(one.publishFile("out/final cut.mp4"))).toEqual(first);
  });

  // @spec INV-WF-033
  it.effect("copies it into a shared artifacts folder", () => Effect.gen(function* () {
    const { step } = yield* claimed({ artifactsRoot: true });
    const { publishFile, folder } = yield* step("page");
    writeFileSync(join(folder, "page.md"), "# Tea");
    const { uri, ...facts } = yield* publishFile("page.md");
    expect(uri).toMatch(/\/attempt-2\/page-page-[0-9a-f]{12}\.md$/);
    expect(readFileSync(uri.replace("file://", ""), "utf8")).toBe("# Tea");
    expect(facts).toEqual({ sha256: sha256Hex("# Tea"), mimeType: "text/markdown", bytes: 5 });
  }));

  // A film's tool may still have been writing when the step published it.
  // @spec INV-WF-033
  it.effect("says the hash and the size of the copy, whatever becomes of the step's own file", () => Effect.gen(function* () {
    const { step } = yield* claimed({ artifactsRoot: true });
    const { publishFile, folder } = yield* step("film");
    const own = join(folder, "film.bin");
    writeFileSync(own, "a".repeat(4 * 1024 * 1024));
    const publishing = yield* Effect.forkChild(publishFile("film.bin"), { startImmediately: true });
    writeFileSync(own, "rewritten");
    const { uri, sha256, bytes } = yield* Fiber.join(publishing);
    const kept = readFileSync(uri.replace("file://", ""));
    expect({ sha256, bytes }).toEqual({ sha256: sha256Hex(kept), bytes: kept.byteLength });
    expect(uri).toContain(sha256.slice(0, 12));
    expect(readdirSync(dirname(uri.replace("file://", "")))).toEqual([uri.split("/").at(-1)]);
  }));

  /** Refuses these paths with this status, and hands everything else on. */
  const refusing = (path: RegExp, status: number) => {
    const asked = { times: 0 };
    interceptFetch((url, init) => {
      if (init?.method !== "POST" || !path.test(new URL(url).pathname)) return undefined;
      asked.times += 1;
      return Response.json({ error: { code: "x", message: "Not taken" } }, { status });
    });
    return asked;
  };

  // Only the file a step returned was recorded. The others were found by their labels, which are extra.
  // @spec INV-WF-043
  it.each(["the shared folder", "R2"])("records every file it stores in %s, also when a file has no labels", async (where) => {
    if (where === "R2") vi.stubGlobal("fetch", (await openFakeR2()).fetch);
    refusing(/\/enrichments$/, 503);
    const { step, srv, runId, base } = await Effect.runPromise(claimed(where === "R2" ? { r2: true } : { artifactsRoot: true }));
    const { publishFile, folder } = await Effect.runPromise(step("page"));
    const files = [["one.png", "same"], ["two.png", "same"], ["voice.flac", "sound"]] as const;
    for (const [name, content] of files) writeFileSync(join(folder, name), content);
    const published = await Promise.all(files.map(([name]) => run(publishFile(name))));
    const recorded = await run(srv.runArtifacts.listForRun(runId));
    expect(recorded.map(({ uri }) => uri).sort()).toEqual(published.map(({ uri }) => uri).sort());
    if (where === "R2") return;
    for (const [index, { uri }] of published.entries()) {
      expect(await (await fetch(`${base}/v1/artifacts/${runId}/${uri.split("/").at(-1)}`)).text()).toBe(files[index]?.[1]);
    }
  });

  // @spec INV-WF-043
  it.live("may be tried again when the control plane cannot be told of the file", () => Effect.gen(function* () {
    const { step } = yield* claimed({ artifactsRoot: true, retryBaseMs: 1 });
    const { publishFile, folder } = yield* step("page");
    writeFileSync(join(folder, "page.md"), "# Tea");
    const asked = refusing(/\/record-file$/, 503);
    expect(yield* Effect.flip(publishFile("page.md"))).toMatchObject({ signature: "artifact_not_recorded", retryable: true });
    expect(asked.times).toBe(11);
  }));

  it.effect("goes on with a control plane that has no records of files to add to", () => Effect.gen(function* () {
    const { step } = yield* claimed({ artifactsRoot: true });
    const { publishFile, folder } = yield* step("page");
    writeFileSync(join(folder, "page.md"), "# Tea");
    refusing(/\/record-file$/, 404);
    expect((yield* publishFile("page.md")).bytes).toBe(5);
  }));

  // @spec INV-WF-034
  it.effect("publishes nothing from outside the run's folder", () => Effect.gen(function* () {
    const { step } = yield* claimed();
    const { publishFile, folder } = yield* step("leak");
    const secret = join(tempDir(), "secret.txt");
    writeFileSync(secret, "secret");
    symlinkSync(secret, join(folder, "link.txt"));
    for (const path of [secret, "../../../secret.txt", "link.txt", ".", "missing.txt"]) {
      expect(yield* Effect.flip(publishFile(path)), path).toMatchObject({ signature: "artifact_missing" });
    }
  }));

  // @spec INV-WF-034
  it.effect("may be tried again when the file could not be stored", () => Effect.gen(function* () {
    const { step, dir, runId } = yield* claimed({ artifactsRoot: true });
    const { publishFile, folder } = yield* step("page");
    writeFileSync(join(folder, "page.md"), "# Tea");
    // Something else is where the run's folder should be.
    mkdirSync(join(dir, "artifacts"), { recursive: true });
    writeFileSync(join(dir, "artifacts", runId), "");
    expect(yield* Effect.flip(publishFile("page.md"))).toMatchObject({ signature: "artifact_not_copied", retryable: true });
  }));

  // @spec INV-WF-034
  it.live("may be tried again when R2 does not take the file, which stays in the run's folder", () => Effect.gen(function* () {
    const r2 = yield* Effect.promise(() => openFakeR2());
    r2.behaviour.refuse = () => 503;
    vi.stubGlobal("fetch", r2.fetch);
    const { step } = yield* claimed({ r2: true, retryBaseMs: 1 });
    const { publishFile, folder } = yield* step("page");
    writeFileSync(join(folder, "page.md"), "# Tea");
    expect(yield* Effect.flip(publishFile("page.md"))).toMatchObject({ signature: "r2_backup_failed", retryable: true });
    expect(readFileSync(join(folder, "page.md"), "utf8")).toBe("# Tea");
  }));

  // Another try does the whole step again, and what an agent or a program in it was paid for.
  // @spec INV-WF-142
  it.live("is sent again when R2 is away for a moment, and not when R2 refuses the key", () => Effect.gen(function* () {
    const r2 = yield* Effect.promise(() => openFakeR2());
    vi.stubGlobal("fetch", r2.fetch);
    const { step } = yield* claimed({ r2: true, retryBaseMs: 1 });
    const { publishFile, folder } = yield* step("page");
    writeFileSync(join(folder, "page.md"), "# Tea");
    r2.behaviour.refuse = () => (r2.requests.length < 4 ? 503 : undefined);
    expect((yield* publishFile("page.md")).uri).toMatch(/^r2:/);
    expect(r2.uploads()).toHaveLength(4);

    r2.behaviour.refuse = () => 403;
    const refused = yield* Effect.flip(publishFile("page.md"));
    expect(refused.message).toBe('Could not upload "page.md": R2 PUT returned HTTP 403. Check the R2 key, and that it may use the bucket "media"');
    expect(refused.retryable).toBeUndefined();
    expect(r2.uploads()).toHaveLength(5);
  }));

  // @spec INV-WF-142
  it.live("is sent again for as long as a step's outcome is, when the control plane is away", () => Effect.gen(function* () {
    const { step } = yield* claimed({ retryBaseMs: 1 });
    const { publishFile, folder } = yield* step("page");
    writeFileSync(join(folder, "page.md"), "# Tea");
    let sent = 0;
    interceptFetch((url) => (url.includes("/files/") && (sent += 1) <= 6 ? new Response("", { status: 503 }) : undefined));
    expect((yield* publishFile("page.md")).bytes).toBe(5);
    expect(sent).toBe(7);
  }));

  // An attempt that has lost its lease may still be uploading when its replacement publishes.
  // @spec INV-WF-033
  it.effect("keeps the files of two attempts apart in R2, also under one name", () => Effect.gen(function* () {
    const r2 = yield* Effect.promise(() => openFakeR2());
    vi.stubGlobal("fetch", r2.fetch);
    for (const attempts of [1, 2]) {
      const { step } = yield* claimed({ r2: true, attempts });
      const { publishFile, folder } = yield* step("page");
      writeFileSync(join(folder, "page.md"), "# Tea");
      const { uri } = yield* publishFile("page.md");
      expect(uri).toMatch(new RegExp(`^r2://media/runs/run_host_[0-9_]+/attempt-${attempts}/page-page-`));
      expect(`r2://media/${r2.uploads().at(-1)}`).toBe(uri);
    }
  }));

  // @spec INV-WF-034
  it.effect("fails for good when the file cannot be read, wherever it would go", () => Effect.gen(function* () {
    for (const options of [{}, { artifactsRoot: true }] as const) {
      const { step } = yield* claimed(options);
      const { publishFile, folder } = yield* step("page");
      writeFileSync(join(folder, "page.md"), "# Tea");
      chmodSync(join(folder, "page.md"), 0);
      // The administrator can read every file.
      if (process.getuid?.() === 0) {
        expect((yield* publishFile("page.md")).bytes).toBe(5);
        continue;
      }
      const refused = yield* Effect.flip(publishFile("page.md"));
      expect(refused).toMatchObject({ signature: "artifact_unreadable" });
      expect(refused.retryable).toBeUndefined();
    }
  }));

  // @spec INV-WF-034
  it.effect("fails for good when the control plane refuses the file", () => Effect.gen(function* () {
    const { step, srv, runId } = yield* claimed();
    const { publishFile, folder } = yield* step("page");
    writeFileSync(join(folder, "page.md"), "# Tea");
    srv.db.raw.prepare(`UPDATE factory_runs SET leased_by_worker = 'w2' WHERE id = ?`).run(runId);
    const refused = yield* Effect.flip(publishFile("page.md"));
    expect(refused).toMatchObject({ signature: "artifact_upload_failed" });
    expect(refused.retryable).toBeUndefined();
  }));
});

describe("the labels of a published file", () => {
  const labels = async (base: string, runId: string) => (await readJson(fetch(`${base}/v1/runs/${runId}/enrichments`), Enrichments)).enrichments;
  const write = (folder: string, name: string, kind: "image" | "video") => {
    const { content } = tinyFile(kind);
    writeFileSync(join(folder, name), "bytes" in content ? content.bytes : "");
  };

  it.effect("are the size of a picture and the length of a video, under the name it is served by", () => Effect.gen(function* () {
    const bin = tempDir();
    fakeProgram(bin, "ffprobe", [`echo '{"streams":[{"codec_type":"video","width":1080,"height":1920}],"format":{"duration":"12.5"}}'`]);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    const { step, base, runId } = yield* claimed();
    const { publishFile, folder } = yield* step("film");
    write(folder, "still.png", "image");
    write(folder, "clip.mp4", "video");
    writeFileSync(join(folder, "notes.md"), "# Tea");
    for (const name of ["still.png", "clip.mp4", "notes.md"]) yield* publishFile(name);
    const [clip, still, ...others] = yield* Effect.promise(() => labels(base, runId));
    expect(others).toEqual([]);
    expect(clip).toMatchObject({ enricher_id: "core-media-probe", tags_json: '["video","9:16"]' });
    expect(clip?.features_json).toMatch(/^{"itemCount":1,"totalBytes":\d+,"totalDurationSeconds":12.5,"mediaKinds":\["video"],"aspectRatios":\["9:16"],"hasAnyVideo":true,"hasAnyAudio":false}$/);
    const Items = Schema.fromJsonString(Schema.Array(Schema.Struct({ filename: Schema.String, width: Schema.Number, durationSeconds: Schema.optional(Schema.Number) })));
    const [video] = yield* Schema.decodeEffect(Items)(clip?.items_json ?? "");
    expect(video).toMatchObject({ width: 1080, durationSeconds: 12.5 });
    expect(yield* Schema.decodeEffect(Items)(still?.items_json ?? "")).toMatchObject([{ width: 1 }]);
    expect((yield* Effect.promise(() => fetch(`${base}/v1/artifacts/${runId}/${video?.filename}`))).status).toBe(200);
  }));

  it.effect("are left out when they cannot be had, and the step goes on", () => Effect.gen(function* () {
    vi.stubEnv("PATH", tempDir());
    const { step, srv, base, runId } = yield* claimed({ artifactsRoot: true });
    const { publishFile, folder } = yield* step("film");
    writeFileSync(join(folder, "clip.mp4"), "not a video");
    expect(yield* publishFile("clip.mp4")).toMatchObject({ mimeType: "video/mp4", bytes: 11 });
    expect(yield* Effect.promise(() => labels(base, runId))).toMatchObject([{ tags_json: '["video"]' }]);
    srv.db.raw.exec("DROP TABLE run_enrichments");
    writeFileSync(join(folder, "clip.mp4"), "not a video either");
    expect(yield* publishFile("clip.mp4")).toMatchObject({ mimeType: "video/mp4", bytes: 18 });
  }));
});
