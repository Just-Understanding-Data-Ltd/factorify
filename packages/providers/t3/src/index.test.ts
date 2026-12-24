import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { TurnTool } from "@factorify/provider-core";
import { ANSWER, describeProvider, failureOf, GIVEN_TOOL, type RequestChanges, type Scene, temporaryFolder, tryTurn, turnRequest } from "@factorify/provider-testing";
import { Effect, Fiber } from "effect";
import { describe, expect, it, vi } from "vitest";
import { t3Provider } from "./index";
import { recordsOf } from "./server";
import { type FakeLook, type FakeT3, fakeT3, type FakeT3Options } from "./testing";

describeProvider(t3Provider, (scene, dir) => fakeT3(scene, dir), (id, value) => `"${id}":${JSON.stringify(value)}`, {
  modelPrefix: "codex/",
  // T3 does not tell an MCP client how many tokens a run used.
  reportsUsage: false,
  connects: false,
});

/** A turn with a fake T3 of its own. */
const attempt = async (options: FakeT3Options = {}, changes: RequestChanges = {}, scene: Scene = "answers") => {
  const made: Array<FakeT3> = [];
  const trial = await tryTurn(
    t3Provider,
    async (played, dir) => {
      const t3 = await fakeT3(played, dir, options);
      made.push(t3);
      return t3;
    },
    scene,
    changes,
  );
  const [t3] = made;
  return t3 ? { ...trial, t3 } : expect.unreachable("the fake should have been made");
};
const running = (...items: NonNullable<FakeLook["items"]>): FakeLook => ({ status: "running", items });
const completed = (...items: NonNullable<FakeLook["items"]>): FakeLook => ({ status: "completed", items });
const said = (text: string, status = "completed") => ({ type: "assistant_message", text, status });

describe("T3 Code", { timeout: 30_000 }, () => {
  it("runs a turn as a thread in the run's own folder, in its strictest mode", async () => {
    const { t3, workspacePath, run } = await attempt({}, { model: "codex/vendor/model-c", prompt: "Say hello\nto everyone" });
    expect(await run()).toMatchObject({ success: { text: ANSWER, nativeSessionId: "thread-1" } });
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
  });

  it("leaves the model to T3 when a turn names none, and refuses one without its instance", async () => {
    const free = await attempt({}, { model: "auto" });
    await free.run();
    expect(free.t3.calls("t3_thread_launch")[0]).not.toHaveProperty("modelSelection");
    for (const changes of [{ model: "gpt-5.5" }, { model: "auto", reasoning: "high" as const }]) {
      const trial = await attempt({}, changes);
      expect(failureOf(await trial.run())).toMatchObject({ reason: "unsupported", retryable: false });
      expect(trial.seen()).toBe("");
    }
  });

  it("carries on in the same thread, and hands on only what is new in it", async () => {
    const { t3, run, outputs } = await attempt({}, { conversation: { nativeSessionId: "thread-old" } });
    expect(await run()).toMatchObject({ success: { text: ANSWER, nativeSessionId: "thread-old" } });
    expect(t3.calls("t3_thread_send")).toMatchObject([{ threadId: "thread-old", message: "Say hello" }]);
    expect(t3.calls("t3_thread_launch")).toEqual([]);
    expect(t3.projects().size).toBe(0);
    expect(JSON.stringify(outputs)).not.toMatch(/earlier/);
  });

  it("gives a thread that goes on the model the turn names, before the message", async () => {
    const onward = { conversation: { nativeSessionId: "thread-old" } };
    const { t3, run, seen } = await attempt({}, { ...onward, model: "codex/model-a", reasoning: "low" });
    expect(await run()).toMatchObject({ success: { text: ANSWER } });
    expect(t3.calls("t3_thread_configure")).toEqual([
      { threadId: "thread-old", modelSelection: { instanceId: "codex", model: "model-a", options: { reasoningEffort: "low" } } },
    ]);
    expect(seen()).toMatch(/"t3_thread_configure"[^]*"t3_thread_send"/);

    const free = await attempt({}, { ...onward, model: "auto" });
    expect(await free.run()).toMatchObject({ _tag: "Success" });
    expect(free.t3.calls("t3_thread_configure")).toEqual([]);

    const refused = await attempt({ refusals: { t3_thread_configure: "Model model-z is not offered by codex" } }, { ...onward, model: "codex/model-z" });
    expect(failureOf(await refused.run())).toMatchObject({ reason: "failed", message: "Model model-z is not offered by codex" });
    expect(refused.t3.calls("t3_thread_send")).toEqual([]);
  });

  it("tells of each piece once, and takes the last message as the answer", async () => {
    const command = { type: "command_execution", title: "Command", text: "$ ls" };
    const { run, outputs } = await attempt({
      looks: [
        running(said("Let me", "running")),
        running(said("Let me look."), { ...command, status: "running" }),
        running(said("Let me look."), { ...command, status: "completed" }, { type: "reasoning", text: "Hm", status: "running" }),
        completed(said("Let me look."), { ...command, status: "completed" }, { type: "reasoning", text: "Hmm." }, said("Two files."), said("", "cancelled")),
      ],
    });
    expect(await run()).toMatchObject({ success: { text: "Two files." } });
    expect(outputs.flatMap(({ events }) => events).map(({ itemType, status, detailText }) => [itemType, status, detailText])).toEqual([
      ["message_delta", "inProgress", "Let me"],
      ["message_delta", "inProgress", " look."],
      ["command_execution", "inProgress", "$ ls"],
      ["command_execution", "completed", "$ ls"],
      ["reasoning", "inProgress", "Hm"],
      ["reasoning", "completed", "m."],
      ["message_delta", "inProgress", "Two files."],
    ]);
  });

  it("shows a command with what it printed, and ends a thought that T3 ends without a word more", async () => {
    const command = { type: "command_execution", title: "Command", text: "$ ls\nnotes.md", commandInput: "ls" };
    const thought = { type: "reasoning", text: "Hm" };
    const { run, outputs } = await attempt({
      looks: [
        running({ ...command, status: "running" }, { ...thought, status: "running" }),
        completed({ ...command, status: "failed", commandOutput: "notes.md" }, thought, said("One file.")),
      ],
    });
    expect(await run()).toMatchObject({ success: { text: "One file." } });
    const events = outputs.flatMap(({ events }) => events).filter(({ itemType }) => itemType !== "message_delta");
    expect(events.map(({ title, status, detailText }) => [title, status, detailText])).toEqual([
      ["ls", "inProgress", ""],
      ["Thinking", "inProgress", "Hm"],
      ["ls", "failed", "notes.md"],
      ["Thinking", "completed", ""],
    ]);
    expect(events[2]?.payloadJson).toBe('{"command":"ls"}');
  });

  it("reads a long answer to its end", async () => {
    const long = "0123456789".repeat(4_500);
    const { run } = await attempt({ looks: [completed(said(long))] });
    expect(await run()).toMatchObject({ success: { text: long } });
  });

  it("stops a thread that waits for a person, and says so", async () => {
    const { t3, run, isRunning } = await attempt({ looks: [{ ...running(said("May I?")), pendingRequests: 1 }] });
    const failure = failureOf(await run());
    expect(failure).toMatchObject({ reason: "failed", retryable: false, said: "May I?", nativeSessionId: "thread-1" });
    expect(failure.message).toContain("nobody is there to give it");
    expect(t3.calls("t3_thread_interrupt")).toMatchObject([{ threadId: "thread-1", stop: true }]);
    expect(isRunning()).toBe(false);
  });

  it("does not try a turn again that a person stopped in T3", async () => {
    const { t3, run } = await attempt({ looks: [{ status: "interrupted" }] });
    expect(failureOf(await run())).toMatchObject({ reason: "failed", retryable: false, message: "The turn was stopped in T3 Code" });
    expect(t3.calls("t3_thread_interrupt")).toEqual([]);
  });

  it("forces a thread to stop that goes on when it is asked to", async () => {
    const { t3, turn, isRunning } = await attempt({ stubborn: true }, {}, "hangs");
    const fiber = Effect.runFork(turn);
    await vi.waitFor(() => expect(isRunning()).toBe(true));
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(t3.calls("t3_thread_force_stop")).toEqual([{ threadId: "thread-1", runId: "run-1" }]);
    expect(isRunning()).toBe(false);
  });

  it("says what T3 refused", async () => {
    const { run } = await attempt({ refusals: { t3_thread_launch: "Model model-z is not offered by codex" } });
    expect(failureOf(await run())).toMatchObject({ reason: "failed", retryable: false, message: "Model model-z is not offered by codex" });
  });
});

describe("tools lent to an agent in T3 Code", { timeout: 30_000 }, () => {
  const toolThatSays = (text: string): TurnTool => ({
    name: GIVEN_TOOL.name,
    description: "The price of a product",
    inputSchema: { type: "object" },
    call: () => Effect.succeed({ text, isError: false }),
  });

  // T3 asks a person before an agent calls a server's tool in its strictest mode, and the others allow far more than our tools.
  it("are called by message, in the same thread, which may do no more than before", async () => {
    const { t3, run, starts } = await attempt({}, { model: "codex/model-a", tools: [toolThatSays("It costs 12 euros")] }, "uses a tool");
    expect(await run()).toMatchObject({ success: { text: "It costs 12 euros", nativeSessionId: "thread-1" } });
    const [launch, ...others] = t3.calls("t3_thread_launch");
    expect(others).toEqual([]);
    expect(launch).toMatchObject({ title: "Factorify: Say hello", runtimeMode: "approval-required" });
    expect(launch?.["message"]).toMatch(/^Say hello\n\nFor this request, and no later one, you may use the tools of mine[^]*\nlook_up_price: The price of a product\n[^]*\n\n\(Nobody watches this thread\./);
    const [answer, ...more] = t3.calls("t3_thread_send");
    expect([answer?.["threadId"], more]).toEqual(["thread-1", []]);
    expect(answer?.["message"]).toMatch(/^I ran [^<]*\n\n<answer-(\w+) tool="look_up_price">\nIt costs 12 euros\n<\/answer-\1>\n\n/);
    expect([t3.calls("t3_thread_configure"), t3.calls("t3_thread_interrupt")]).toEqual([[], []]);
    expect(starts()).toBe(1);
  });

  it("fit in what T3 takes in one message, or the turn starts no thread", async () => {
    const long = await attempt({}, { tools: [toolThatSays("x".repeat(200_000))] }, "uses a tool");
    expect(await long.run()).toMatchObject({ _tag: "Success" });
    expect(long.t3.calls("t3_thread_send")[0]?.["message"]).toMatch(/ tool="look_up_price">\nx+\n[^]*characters left out/);
    const tooLong = await attempt({}, { prompt: "x".repeat(119_500), tools: [toolThatSays("12")] }, "uses a tool");
    expect(failureOf(await tooLong.run()).message).toMatch(/^The prompt has 1\d+ characters, and T3 Code takes 1\d+ at most$/);
    expect(tooLong.t3.calls("t3_thread_launch")).toEqual([]);
  });
});

describe("the projects T3 Code runs threads in", () => {
  it("are one for each run's folder, and go when it has gone", async () => {
    const { t3, instance, run, workspacePath } = await attempt();
    await run();
    await run();
    expect(t3.projects().size).toBe(1);
    expect(t3.calls("t3_thread_launch").map(({ projectId }) => projectId)).toEqual(["project-1", "project-1"]);

    const next = join(temporaryFolder(), "next");
    mkdirSync(next);
    rmSync(workspacePath, { recursive: true });
    await Effect.runPromise(t3Provider.runTurn({ ...turnRequest(), ...instance, workspacePath: next }));
    expect(t3.calls("t3_project_delete")).toEqual([{ projectId: "project-1", force: true }]);
    expect([...t3.projects().values()]).toEqual([expect.stringMatching(/next$/)]);
  });

  it("stay when somebody else made them", async () => {
    const { t3, instance, run, workspacePath } = await attempt();
    await run();
    // What Factorify wrote down is all that it goes by.
    rmSync(join(recordsOf(instance), "projects"), { recursive: true });
    await run();
    expect(readdirSync(recordsOf(instance))).toEqual(["token.json"]);
    rmSync(workspacePath, { recursive: true });
    await run();
    expect(t3.calls("t3_project_delete")).toEqual([]);
  });
});

describe("signing in to T3 Code", () => {
  it("needs nobody: the first turn pairs with T3's own program, and the next ones use the token", async () => {
    const { t3, instance, run } = await attempt({ token: "none" }, { env: { ANTHROPIC_API_KEY: "a-secret-of-the-host" } });
    expect(await run()).toMatchObject({ _tag: "Success" });
    expect(t3.pairing()).toContain(`auth pairing create --json --ttl 5m --label Factorify --base-dir ${t3.home}\n`);
    expect(t3.pairing()).not.toContain("a-secret-of-the-host");
    expect(statSync(join(recordsOf(instance), "token.json")).mode & 0o777).toBe(0o600);
    const before = t3.pairing();
    expect(await run()).toMatchObject({ _tag: "Success" });
    expect(t3.pairing()).toBe(before);
    expect(t3.requests().filter(({ path }) => path === "/oauth/mcp/token")).toHaveLength(1);
  });

  it("happens again, once, when T3 has forgotten the token", async () => {
    const { t3, run } = await attempt({ token: "forgotten" });
    expect(await run()).toMatchObject({ _tag: "Success" });
    expect(t3.requests().filter(({ path }) => path === "/oauth/mcp/register")).toHaveLength(1);
  });

  it("is shared by turns that begin together", async () => {
    const { t3, instance, run } = await attempt({ token: "none" });
    await Promise.all([run(), Effect.runPromise(t3Provider.runTurn({ ...turnRequest(), ...instance }))]);
    expect(t3.requests().filter(({ path }) => path === "/oauth/mcp/register")).toHaveLength(1);
  });

  it("never happens for a list of models, a status or a look whether T3 is there", async () => {
    const { t3, instance } = await attempt({ token: "none" });
    const { reason, message } = await Effect.runPromise(Effect.flip(t3Provider.models(instance)));
    expect(reason).toBe("signed_out");
    expect(message).toContain("its first turn");
    expect(await Effect.runPromise(t3Provider.isPresent(instance))).toBe(true);
    const onPath = { ...instance.host, env: { PATH: join(t3.home, "..") } };
    expect((await Effect.runPromise(t3Provider.signIn?.status(onPath) ?? Effect.die("no sign-in"))).oauthStatus).toBe("unknown");
    expect(t3.seen()).toBe("");
  });

  it("fails with why, and without the code", async () => {
    const { instance, run } = await attempt({ token: "none" });
    writeFileSync(instance.setup.binaryPath ?? "", "#!/bin/sh\necho 'PAIR-1234 no such command'\nexit 1\n");
    const failure = failureOf(await run());
    expect(failure.reason).toBe("signed_out");
    expect(failure.message).toMatch(/auth pairing create" made no code \(it ended with 1\)/);
    expect(failure.message).not.toContain("PAIR-1234");
  });
});

describe("a machine without T3 Code running", () => {
  it("does not offer it, and says what to do when it is asked", async () => {
    const { t3, instance, run } = await attempt();
    rmSync(join(t3.home, "userdata", "server-runtime.json"));
    expect(await Effect.runPromise(t3Provider.isPresent(instance))).toBe(false);
    const failure = failureOf(await run());
    expect(failure).toMatchObject({ reason: "failed", retryable: true });
    expect(failure.message).toMatch(/not running on this machine.*Start it/);
    expect(t3.seen()).toBe("");
  });

  it("is looked for in the folder a person named, from the home of whoever runs the worker", async () => {
    const { t3, instance } = await attempt();
    const setup = { ...instance.setup, homePath: `~/${basename(t3.home)}` };
    const isPresent = (home: string) => Effect.runPromise(t3Provider.isPresent({ setup, host: { ...instance.host, home } }));
    expect(await isPresent(dirname(t3.home))).toBe(true);
    expect(await isPresent("/nowhere")).toBe(false);
  });

  it("is told apart from one whose T3 does not answer", async () => {
    const { t3, run } = await attempt();
    writeFileSync(join(t3.home, "userdata", "server-runtime.json"), JSON.stringify({ origin: "http://127.0.0.1:2" }));
    const failure = failureOf(await run());
    expect(failure).toMatchObject({ reason: "failed", retryable: true });
    expect(failure.message).toMatch(/did not answer at http:\/\/127\.0\.0\.1:2\. .*ECONNREFUSED/);
  });

  it("cannot be set to another host, or to pay with a key", () => {
    expect(t3Provider.missingSetup({})).toBeUndefined();
    expect(t3Provider.missingSetup({ homePath: "/elsewhere" })).toBeUndefined();
    expect(t3Provider.missingSetup({ baseUrl: "https://t3.example" })).toMatch(/Remove the base URL/);
    expect(t3Provider.missingSetup({ apiKey: "k" })).toMatch(/no API key/);
  });
});
