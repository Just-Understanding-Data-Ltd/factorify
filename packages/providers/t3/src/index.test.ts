import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import type { TurnTool } from "@factorify/provider-core";
import { ANSWER, describeProvider, failureOf, GIVEN_TOOL, type RequestChanges, type Scene, temporaryFolder, tryTurn, turnRequest } from "@factorify/provider-testing";
import { Effect, Fiber } from "effect";
import { t3Provider } from "./index";
import { recordsOf } from "./server";
import { type FakeLook, type FakeT3, fakeT3, type FakeT3Options } from "./testing";

describeProvider(t3Provider, (scene, dir) => fakeT3(scene, dir), (id, value) => `"${id}":${JSON.stringify(value)}`, {
  modelPrefix: "codex/",
  // T3 does not tell an MCP client how many tokens a run used.
  reportsUsage: false,
  connects: false,
  hasProgram: false,
});

/** A turn with a fake T3 of its own. */
const attempt = (options: FakeT3Options = {}, changes: RequestChanges = {}, scene: Scene = "answers") => Effect.gen(function* () {
  const made: Array<FakeT3> = [];
  const trial = yield* tryTurn(
    t3Provider,
    (played, dir) => Effect.tap(fakeT3(played, dir, options), (t3) => Effect.sync(() => made.push(t3))),
    scene,
    changes,
  );
  const [t3] = made;
  return t3 ? { ...trial, t3 } : expect.unreachable("the fake should have been made");
});
const running = (...items: NonNullable<FakeLook["items"]>): FakeLook => ({ status: "running", items });
const completed = (...items: NonNullable<FakeLook["items"]>): FakeLook => ({ status: "completed", items });
const said = (text: string, status = "completed") => ({ type: "assistant_message", text, status });

describe("T3 Code", { timeout: 30_000 }, () => {
  it.live("runs a turn as a thread in the run's own folder, in its strictest mode", () => Effect.gen(function* () {
    const { t3, workspacePath, run } = yield* attempt({}, { model: "codex/vendor/model-c", prompt: "Say hello\nto everyone" });
    expect(yield* run()).toMatchObject({ success: { text: ANSWER, nativeSessionId: "thread-1" } });
    expect([...t3.projects().values()]).toEqual([expect.stringMatching(new RegExp(`${workspacePath}$`))]);
    const [launch, ...others] = t3.calls("t3_thread_launch");
    expect(others).toEqual([]);
    const { message, clientRequestId, ...rest } = launch ?? {};
    expect(rest).toEqual({
      projectId: "project-1",
      title: "Factorify: Say hello",
      modelSelection: { instanceId: "codex", model: "vendor/model-c" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
    });
    expect(message).toMatch(/^Say hello\nto everyone\n\n\(Nobody watches this thread\./);
    expect(clientRequestId).toMatch(/./);
  }));

  it.live("leaves the model to T3 when a turn names none, and refuses one without its instance", () => Effect.gen(function* () {
    const free = yield* attempt({}, { model: "auto" });
    yield* free.run();
    expect(free.t3.calls("t3_thread_launch")[0]).not.toHaveProperty("modelSelection");
    for (const changes of [{ model: "gpt-5.5" }, { model: "auto", reasoning: "high" as const }]) {
      const trial = yield* attempt({}, changes);
      expect(failureOf(yield* trial.run())).toMatchObject({ reason: "unsupported", retryable: false });
      expect(trial.seen()).toBe("");
    }
  }));

  it.live("carries on in the same thread, and hands on only what is new in it", () => Effect.gen(function* () {
    const { t3, run, outputs } = yield* attempt({}, { conversation: { nativeSessionId: "thread-old" } });
    expect(yield* run()).toMatchObject({ success: { text: ANSWER, nativeSessionId: "thread-old" } });
    expect(t3.calls("t3_thread_send")).toMatchObject([{ threadId: "thread-old", message: "Say hello" }]);
    expect(t3.calls("t3_thread_launch")).toEqual([]);
    expect(t3.projects().size).toBe(0);
    expect(JSON.stringify(outputs)).not.toMatch(/earlier/);
  }));

  it.live("gives a thread that goes on the model the turn names, before the message", () => Effect.gen(function* () {
    const onward = { conversation: { nativeSessionId: "thread-old" } };
    const { t3, run, seen } = yield* attempt({}, { ...onward, model: "codex/model-a", reasoning: "low" });
    expect(yield* run()).toMatchObject({ success: { text: ANSWER } });
    expect(t3.calls("t3_thread_configure")).toEqual([
      { threadId: "thread-old", modelSelection: { instanceId: "codex", model: "model-a", options: { reasoningEffort: "low" } } },
    ]);
    expect(seen()).toMatch(/"t3_thread_configure"[^]*"t3_thread_send"/);

    const free = yield* attempt({}, { ...onward, model: "auto" });
    expect(yield* free.run()).toMatchObject({ _tag: "Success" });
    expect(free.t3.calls("t3_thread_configure")).toEqual([]);

    const refused = yield* attempt({ refusals: { t3_thread_configure: "Model model-z is not offered by codex" } }, { ...onward, model: "codex/model-z" });
    expect(failureOf(yield* refused.run())).toMatchObject({ reason: "failed", message: "Model model-z is not offered by codex" });
    expect(refused.t3.calls("t3_thread_send")).toEqual([]);
  }));

  it.live("tells of each piece once, and takes the last message as the answer", () => Effect.gen(function* () {
    const command = { type: "command_execution", title: "Command", text: "$ ls" };
    const { run, outputs } = yield* attempt({
      looks: [
        running(said("Let me", "running")),
        running(said("Let me look."), { ...command, status: "running" }),
        running(said("Let me look."), { ...command, status: "completed" }, { type: "reasoning", text: "Hm", status: "running" }),
        completed(said("Let me look."), { ...command, status: "completed" }, { type: "reasoning", text: "Hmm." }, said("Two files."), said("", "cancelled")),
      ],
    });
    expect(yield* run()).toMatchObject({ success: { text: "Two files." } });
    expect(outputs.flatMap(({ events }) => events).map(({ itemType, status, detailText }) => [itemType, status, detailText])).toEqual([
      ["message_delta", "inProgress", "Let me"],
      ["message_delta", "inProgress", " look."],
      ["command_execution", "inProgress", "$ ls"],
      ["command_execution", "completed", "$ ls"],
      ["reasoning", "inProgress", "Hm"],
      ["reasoning", "completed", "m."],
      ["message_delta", "inProgress", "Two files."],
    ]);
  }));

  it.live("shows a command with what it printed, and ends a thought that T3 ends without a word more", () => Effect.gen(function* () {
    const command = { type: "command_execution", title: "Command", text: "$ ls\nnotes.md", commandInput: "ls" };
    const thought = { type: "reasoning", text: "Hm" };
    const { run, outputs } = yield* attempt({
      looks: [
        running({ ...command, status: "running" }, { ...thought, status: "running" }),
        completed({ ...command, status: "failed", commandOutput: "notes.md" }, thought, said("One file.")),
      ],
    });
    expect(yield* run()).toMatchObject({ success: { text: "One file." } });
    const events = outputs.flatMap(({ events }) => events).filter(({ itemType }) => itemType !== "message_delta");
    expect(events.map(({ title, status, detailText }) => [title, status, detailText])).toEqual([
      ["ls", "inProgress", ""],
      ["Thinking", "inProgress", "Hm"],
      ["ls", "failed", "notes.md"],
      ["Thinking", "completed", ""],
    ]);
    expect(events[2]?.payloadJson).toBe('{"command":"ls"}');
  }));

  it.live("reads a long answer to its end", () => Effect.gen(function* () {
    const long = "0123456789".repeat(4_500);
    const { run } = yield* attempt({ looks: [completed(said(long))] });
    expect(yield* run()).toMatchObject({ success: { text: long } });
  }));

  it.live("stops a thread that waits for a person, and says so", () => Effect.gen(function* () {
    const { t3, run, isRunning } = yield* attempt({ looks: [{ ...running(said("May I?")), pendingRequests: 1 }] });
    const failure = failureOf(yield* run());
    expect(failure).toMatchObject({ reason: "failed", retryable: false, said: "May I?", nativeSessionId: "thread-1" });
    expect(failure.message).toContain("nobody is there to give it");
    expect(t3.calls("t3_thread_interrupt")).toMatchObject([{ threadId: "thread-1", stop: true }]);
    expect(isRunning()).toBe(false);
  }));

  it.live("does not try a turn again that a person stopped in T3", () => Effect.gen(function* () {
    const { t3, run } = yield* attempt({ looks: [{ status: "interrupted" }] });
    expect(failureOf(yield* run())).toMatchObject({ reason: "failed", retryable: false, message: "The turn was stopped in T3 Code" });
    expect(t3.calls("t3_thread_interrupt")).toEqual([]);
  }));

  it.live("forces a thread to stop that goes on when it is asked to", () => Effect.gen(function* () {
    const { t3, turn, isRunning } = yield* attempt({ stubborn: true }, {}, "hangs");
    const fiber = yield* Effect.forkChild(turn, { startImmediately: true });
    yield* Effect.promise(() => vi.waitFor(() => expect(isRunning()).toBe(true)));
    yield* Fiber.interrupt(fiber);
    expect(t3.calls("t3_thread_force_stop")).toEqual([{ threadId: "thread-1", runId: "run-1" }]);
    expect(isRunning()).toBe(false);
  }));

  it.live("says what T3 refused", () => Effect.gen(function* () {
    const { run } = yield* attempt({ refusals: { t3_thread_launch: "Model model-z is not offered by codex" } });
    expect(failureOf(yield* run())).toMatchObject({ reason: "failed", retryable: false, message: "Model model-z is not offered by codex" });
  }));
});

describe("tools lent to an agent in T3 Code", { timeout: 30_000 }, () => {
  const toolThatSays = (text: string): TurnTool => ({
    name: GIVEN_TOOL.name,
    description: "The price of a product",
    inputSchema: { type: "object" },
    call: () => Effect.succeed({ text, isError: false }),
  });

  // T3 asks a person before an agent calls a server's tool in its strictest mode, and the others allow far more than our tools.
  it.live("are called by message, in the same thread, which may do no more than before", () => Effect.gen(function* () {
    const { t3, run, starts } = yield* attempt({}, { model: "codex/model-a", tools: [toolThatSays("It costs 12 euros")] }, "uses a tool");
    expect(yield* run()).toMatchObject({ success: { text: "It costs 12 euros", nativeSessionId: "thread-1" } });
    const [launch, ...others] = t3.calls("t3_thread_launch");
    expect(others).toEqual([]);
    expect(launch).toMatchObject({ title: "Factorify: Say hello", runtimeMode: "approval-required" });
    expect(launch?.["message"]).toMatch(/^Say hello\n\nFor this request, and no later one, you may use the tools of mine[^]*\nlook_up_price: The price of a product\n[^]*\n\n\(Nobody watches this thread\./);
    const [answer, ...more] = t3.calls("t3_thread_send");
    expect([answer?.["threadId"], more]).toEqual(["thread-1", []]);
    expect(answer?.["message"]).toMatch(/^I ran [^<]*\n\n<answer-(\w+) tool="look_up_price">\nIt costs 12 euros\n<\/answer-\1>\n\n/);
    expect([t3.calls("t3_thread_configure"), t3.calls("t3_thread_interrupt")]).toEqual([[], []]);
    expect(starts()).toBe(1);
  }));

  it.live("fit in what T3 takes in one message, or the turn starts no thread", () => Effect.gen(function* () {
    const long = yield* attempt({}, { tools: [toolThatSays("x".repeat(200_000))] }, "uses a tool");
    expect(yield* long.run()).toMatchObject({ _tag: "Success" });
    expect(long.t3.calls("t3_thread_send")[0]?.["message"]).toMatch(/ tool="look_up_price">\nx+\n[^]*characters left out/);
    const tooLong = yield* attempt({}, { prompt: "x".repeat(119_500), tools: [toolThatSays("12")] }, "uses a tool");
    expect(failureOf(yield* tooLong.run()).message).toMatch(/^The prompt has 1\d+ characters, and T3 Code takes 1\d+ at most$/);
    expect(tooLong.t3.calls("t3_thread_launch")).toEqual([]);
  }));
});

describe("the projects T3 Code runs threads in", () => {
  it.live("are one for each run's folder, and go when it has gone", () => Effect.gen(function* () {
    const { t3, instance, run, workspacePath } = yield* attempt();
    yield* run();
    yield* run();
    expect(t3.projects().size).toBe(1);
    expect(t3.calls("t3_thread_launch").map(({ projectId }) => projectId)).toEqual(["project-1", "project-1"]);

    const next = join(temporaryFolder(), "next");
    mkdirSync(next);
    rmSync(workspacePath, { recursive: true });
    yield* t3Provider.runTurn({ ...turnRequest(), ...instance, workspacePath: next });
    expect(t3.calls("t3_project_delete")).toEqual([{ projectId: "project-1", force: true }]);
    expect([...t3.projects().values()]).toEqual([expect.stringMatching(/next$/)]);
  }));

  it.live("stay when somebody else made them", () => Effect.gen(function* () {
    const { t3, instance, run, workspacePath } = yield* attempt();
    yield* run();
    // What Factorify wrote down is all that it goes by.
    rmSync(join(recordsOf(instance), "projects"), { recursive: true });
    yield* run();
    expect(readdirSync(recordsOf(instance))).toEqual(["token.json"]);
    rmSync(workspacePath, { recursive: true });
    yield* run();
    expect(t3.calls("t3_project_delete")).toEqual([]);
  }));
});

describe("signing in to T3 Code", () => {
  it.live("needs nobody: the first turn pairs with T3's own program, and the next ones use the token", () => Effect.gen(function* () {
    const { t3, instance, run } = yield* attempt({ token: "none" }, { env: { ANTHROPIC_API_KEY: "a-secret-of-the-host" } });
    expect(yield* run()).toMatchObject({ _tag: "Success" });
    expect(t3.pairing()).toContain(`auth pairing create --json --ttl 5m --label Factorify --base-dir ${t3.home}\n`);
    expect(t3.pairing()).not.toContain("a-secret-of-the-host");
    expect(statSync(join(recordsOf(instance), "token.json")).mode & 0o777).toBe(0o600);
    const before = t3.pairing();
    expect(yield* run()).toMatchObject({ _tag: "Success" });
    expect(t3.pairing()).toBe(before);
    expect(t3.requests().filter(({ path }) => path === "/oauth/mcp/token")).toHaveLength(1);
  }));

  it.live("happens again, once, when T3 has forgotten the token", () => Effect.gen(function* () {
    const { t3, run } = yield* attempt({ token: "forgotten" });
    expect(yield* run()).toMatchObject({ _tag: "Success" });
    expect(t3.requests().filter(({ path }) => path === "/oauth/mcp/register")).toHaveLength(1);
  }));

  it.live("is shared by turns that begin together", () => Effect.gen(function* () {
    const { t3, instance, run } = yield* attempt({ token: "none" });
    yield* Effect.all([run(), t3Provider.runTurn({ ...turnRequest(), ...instance })], { concurrency: "unbounded" });
    expect(t3.requests().filter(({ path }) => path === "/oauth/mcp/register")).toHaveLength(1);
  }));

  it.live("never happens for a list of models, a status or a look whether T3 is there", () => Effect.gen(function* () {
    const { t3, instance } = yield* attempt({ token: "none" });
    const { reason, message } = yield* Effect.flip(t3Provider.models(instance));
    expect(reason).toBe("signed_out");
    expect(message).toContain("its first turn");
    expect(yield* t3Provider.isPresent(instance)).toBe(true);
    const onPath = { ...instance.host, env: { PATH: join(t3.home, "..") } };
    expect((yield* t3Provider.signIn?.status(onPath) ?? Effect.die("no sign-in")).oauthStatus).toBe("unknown");
    expect(t3.seen()).toBe("");
  }));

  it.live("fails with why, and without the code", () => Effect.gen(function* () {
    const { instance, run } = yield* attempt({ token: "none" });
    writeFileSync(instance.setup.binaryPath ?? "", "#!/bin/sh\necho 'PAIR-1234 no such command'\nexit 1\n");
    const failure = failureOf(yield* run());
    expect(failure.reason).toBe("signed_out");
    expect(failure.message).toMatch(/auth pairing create" made no code \(it ended with 1\)/);
    expect(failure.message).not.toContain("PAIR-1234");
  }));
});

describe("a machine without T3 Code running", () => {
  it.live("does not offer it, and says what to do when it is asked", () => Effect.gen(function* () {
    const { t3, instance, run } = yield* attempt();
    rmSync(join(t3.home, "userdata", "server-runtime.json"));
    expect(yield* t3Provider.isPresent(instance)).toBe(false);
    const failure = failureOf(yield* run());
    expect(failure).toMatchObject({ reason: "failed", retryable: true });
    expect(failure.message).toMatch(/not running on this machine.*Start it/);
    expect(t3.seen()).toBe("");
  }));

  it.live("is looked for in the folder a person named, from the home of whoever runs the worker", () => Effect.gen(function* () {
    const { t3, instance } = yield* attempt();
    const setup = { ...instance.setup, homePath: `~/${basename(t3.home)}` };
    const isPresent = (home: string) => t3Provider.isPresent({ setup, host: { ...instance.host, home } });
    expect(yield* isPresent(dirname(t3.home))).toBe(true);
    expect(yield* isPresent("/nowhere")).toBe(false);
  }));

  it.live("is told apart from one whose T3 does not answer", () => Effect.gen(function* () {
    const { t3, run } = yield* attempt();
    writeFileSync(join(t3.home, "userdata", "server-runtime.json"), JSON.stringify({ origin: "http://127.0.0.1:2" }));
    const failure = failureOf(yield* run());
    expect(failure).toMatchObject({ reason: "failed", retryable: true });
    expect(failure.message).toMatch(/did not answer at http:\/\/127\.0\.0\.1:2\. .*ECONNREFUSED/);
  }));

  it("cannot be set to another host, or to pay with a key", () => {
    expect(t3Provider.missingSetup({})).toBeUndefined();
    expect(t3Provider.missingSetup({ homePath: "/elsewhere" })).toBeUndefined();
    expect(t3Provider.missingSetup({ baseUrl: "https://t3.example" })).toMatch(/Remove the base URL/);
    expect(t3Provider.missingSetup({ apiKey: "k" })).toMatch(/no API key/);
  });
});
