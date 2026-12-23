import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardsOf, isAlive, tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type ControlPlaneClient, type ProviderCredential, WorkerClientError } from "./client";
import { createWorkerOAuthManager, OAUTH_LIMITS } from "./oauth-driver";
import { fakeProgram, linesOf } from "./testing";

type Poll = Effect.Success<ReturnType<ControlPlaneClient["pollOAuthFlows"]>>;
type Report = Parameters<ControlPlaneClient["updateOAuthFlow"]>[0];

/** A worker whose control plane answers its polls with these, one after the other, and then with nothing new. */
const workerWith = (
  answers: ReadonlyArray<Partial<Poll>>,
  options: {
    readonly limits?: Partial<typeof OAUTH_LIMITS>;
    readonly settings?: (providerId: string) => Effect.Effect<Partial<ProviderCredential>, WorkerClientError>;
    /** The control plane is an older one, which does not say which providers it has. */
    readonly isOlder?: true;
    /** What happens to a report on its way to the control plane. */
    readonly onTheWay?: (report: Report) => Effect.Effect<void, WorkerClientError>;
  } = {},
) => {
  const told: Array<Report> = [];
  let polls = 0;
  const manager = createWorkerOAuthManager(
    {
      pollOAuthFlows: () =>
        Effect.sync(() => {
          const answer = answers[polls];
          polls += 1;
          return { pendingFlows: [], submittedCodes: [], cancelledFlowIds: [], ...(options.isOlder ? {} : { instances: [] }), ...answer };
        }),
      resolveProviderCredential: (providerId) =>
        Effect.map(options.settings?.(providerId) ?? Effect.succeed({}), (settings) => ({ providerId, authMode: "oauth" as const, ...settings })),
      updateOAuthFlow: (report) => Effect.andThen(options.onTheWay?.(report) ?? Effect.void, Effect.sync(() => void told.push(report))),
    },
    "w1",
    (effect) => void Effect.runPromise(effect),
    { ...OAUTH_LIMITS, ...options.limits },
  );
  onTestFinished(() => manager.stopAll());
  return {
    manager,
    told,
    poll: () => Effect.runPromise(manager.pollAndDrive()),
    /** The first report of this state, once it has come. */
    hears: (status: string) =>
      vi.waitFor(() => {
        const report = told.find((each) => each.status === status);
        expect(report, JSON.stringify(told)).toBeDefined();
        return report;
      }, { timeout: 10_000 }),
  };
};

const starts = (flow: { readonly protocol: string; readonly binaryPath?: string; readonly homePath?: string }): Partial<Poll> => ({
  pendingFlows: [{ flowId: "flow-1", providerId: "p", authMethod: "oauth", homePath: null, binaryPath: null, ...flow }],
});
const pastes = (code: string, flowId = "flow-1"): Partial<Poll> => ({ submittedCodes: [{ flowId, code }] });

/** A login program of Cursor's that carries out these lines of sh. */
const program = (...lines: ReadonlyArray<string>) => starts({ protocol: "cursor-acp", binaryPath: fakeProgram(tempDir(), "login", lines) });
const LINK = "https://www.cursor.com/loginDeepControl?a=1";
const outOfReach = new WorkerClientError({ endpoint: "report", message: "Out of reach" });

describe("a provider's sign-in", () => {
  it("names the command to run when it needs somebody at the worker", async () => {
    const { poll, hears } = workerWith([starts({ protocol: "opencode-acp" })]);
    await poll();
    expect((await hears("failed"))?.detailMessage).toContain("opencode auth login");
  });

  it("says that the program is not there, whatever the system calls that", async () => {
    const { poll, hears } = workerWith([starts({ protocol: "cursor-acp" })]);
    await poll();
    expect((await hears("failed"))?.detailMessage).toBe("cursor-agent is not installed on this worker's machine.");
  });

  // A second account begins with a new folder, and Codex refuses one that is not there.
  it("makes the settings folder it is for, or says why it could not", async () => {
    const homePath = join(tempDir(), "of-its-own", "cursor");
    const binaryPath = fakeProgram(tempDir(), "login", ['[ -d "$CURSOR_CONFIG_DIR" ]']);
    const { poll, hears } = workerWith([starts({ protocol: "cursor-acp", binaryPath, homePath }), { pendingFlows: [{ flowId: "flow-2", providerId: "p", protocol: "cursor-acp", authMethod: "oauth", homePath: join(binaryPath, "below"), binaryPath }] }]);
    await poll();
    expect(await hears("authenticated")).toMatchObject({ flowId: "flow-1" });
    expect(statSync(homePath).mode & 0o777).toBe(0o700);
    await poll();
    expect((await hears("failed"))?.detailMessage).toMatch(/^The settings folder .*login\/below could not be made: ENOTDIR/);
  });

  // One list of sites served every provider, so a program could show an operator a link to another vendor's.
  it("shows only links on the provider's own sites", async () => {
    const { poll, told, hears } = workerWith([
      program(`echo 'https://claude.ai/x https://evil-cursor.com/x https://cursor.com.evil.example/x ${LINK}'`, "sleep 1"),
    ]);
    await poll();
    await hears("awaiting_code");
    expect(told.flatMap(({ signInUrl }) => (signInUrl ? [signInUrl] : []))).toEqual([LINK]);
  });

  it.each([
    ["right", "authenticated"],
    ["wrong", "failed"],
  ])("gives its program the code that a person pasted, and reports how that ended: %s, %s", async (code, status) => {
    const { poll, hears } = workerWith([program("IFS= read -r code", '[ "$code" = right ]'), pastes(` ${code}\n`)]);
    await poll();
    await poll();
    expect(await hears(status)).toMatchObject({ flowId: "flow-1" });
  });

  // It ran `agy login`, which waits for a browser on the worker's machine. "Code submitted" then stayed for ever.
  it.each([
    ["4/right", "authenticated", "Signed in."],
    ["4/wrong", "failed", 'Signing in failed: token exchange failed: oauth2: "invalid_grant" "Bad Request". The code is wrong, too old or was used before.'],
  ])("is the one of Antigravity, which ends once it has a code: %s, %s", async (code, status, detailMessage) => {
    const dir = tempDir();
    fakeProgram(dir, "agy", [
      '[ "$*" = "login --no-browser" ] || exec sleep 20',
      "echo 'Open this URL in a browser to sign in with Google:'",
      "echo 'https://accounts.google.com/o/oauth2/auth?client_id=1&state=x'",
      "echo 'Paste the authorization code (or full callback URL) and press Enter:'",
      "IFS= read -r code",
      '[ "$code" = 4/right ] && exit 0',
      `echo 'Error: token exchange failed: oauth2: "invalid_grant" "Bad Request"' >&2`,
      "exit 1",
    ]);
    vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
    const { poll, hears } = workerWith([starts({ protocol: "agy-stream-json" }), pastes(code)]);
    await poll();
    expect(await hears("awaiting_code")).toMatchObject({ signInUrl: "https://accounts.google.com/o/oauth2/auth?client_id=1&state=x", userCode: null });
    await poll();
    expect(await hears(status)).toMatchObject({ flowId: "flow-1", detailMessage });
  });

  // The page said "login sign-in exited with code 1", and nothing of why.
  it("tells why it failed though the program says so only as it ends", async () => {
    const { poll, hears } = workerWith([program("(sleep 0.3; echo 'Error: no such account' >&2) &", "exit 1")]);
    await poll();
    expect((await hears("failed"))?.detailMessage).toBe("Signing in failed: no such account.");
  });

  it("says so when the program did not tell why it failed", async () => {
    const { poll, hears } = workerWith([program("exit 3")]);
    await poll();
    expect((await hears("failed"))?.detailMessage).toBe("cursor-agent login ended with exit code 3 before anyone was signed in.");
  });

  // Each of these went on for ever, or for as long as nobody said a word about it.
  it.each([
    ["asks for the code again", ["while IFS= read -r code; do echo 'Invalid code, paste it again:'; done"], { complaintMs: 100 }, "Signing in failed: Invalid code, paste it again."],
    ["does not say what became of the code", ["IFS= read -r code", "exec sleep 20"], { codeMs: 300 }, "cursor-agent login did not say whether it took the code."],
    ["shows no page to sign in on", ["echo 'Which account? [1/2]'", "exec sleep 20"], { pageMs: 400 }, 'cursor-agent login showed no page to sign in on. It last said "Which account? [1/2]".'],
    ["waits for a person who does not come", [`echo '${LINK}'`, "exec sleep 20"], { totalMs: 600 }, "Nobody finished this sign-in in time. Start it again."],
  ] as const)("ends when its program %s", async (_, lines, limits, detailMessage) => {
    const pidFile = join(tempDir(), "pid");
    const { poll, hears } = workerWith([program(`echo $$ > '${pidFile}'`, ...lines), pastes("abc")], { limits });
    await poll();
    if (!("pageMs" in limits) && !("totalMs" in limits)) await poll();
    expect((await hears("failed"))?.detailMessage).toBe(detailMessage);
    await vi.waitFor(() => expect(isAlive(Number(linesOf(pidFile)[0]))).toBe(false), { timeout: 4_000 });
  });
});

describe("a sign-in and the control plane", () => {
  it("is ended when the control plane says that it is under way and this worker, started again since, has no such program", async () => {
    const { poll, told, hears } = workerWith([{ openFlowIds: ["flow-9"] }]);
    await poll();
    expect(await hears("failed")).toMatchObject({ flowId: "flow-9", detailMessage: "The worker was started again during this sign-in. Start the sign-in again." });
    expect(told).toHaveLength(1);
  });

  // The code was thrown away without a word.
  it("is ended when a code comes for a program that this worker no longer has", async () => {
    const { poll, hears } = workerWith([pastes("abc", "flow-9")]);
    await poll();
    expect(await hears("failed")).toMatchObject({ flowId: "flow-9" });
  });

  it("is told again when the control plane did not hear how it ended, and then no more", async () => {
    let isReachable = false;
    const { poll, told, hears } = workerWith([{ ...program("exit 0"), openFlowIds: ["flow-1"] }, { openFlowIds: ["flow-1"] }, { openFlowIds: ["flow-1"] }], {
      onTheWay: () => (isReachable ? Effect.void : outOfReach),
    });
    await poll();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(told).toEqual([]);
    isReachable = true;
    await poll();
    expect(await hears("authenticated")).toMatchObject({ flowId: "flow-1" });
    expect(told).toHaveLength(1);
  });

  it("is told in the order in which it went", async () => {
    const { poll, told, hears } = workerWith([program(`echo '${LINK}'`, "sleep 0.2", "exit 1")], {
      onTheWay: ({ status }) => (status === "awaiting_code" ? Effect.sleep("800 millis") : Effect.void),
    });
    await poll();
    await hears("failed");
    expect(told.map(({ status }) => status)).toEqual(["awaiting_code", "failed"]);
  });

  it.each([
    ["was cancelled", { cancelledFlowIds: ["flow-1"] }],
    ["has ended there", { openFlowIds: [] }],
  ])("stops its program when it %s, and says nothing more of it", async (_, answer) => {
    const pidFile = join(tempDir(), "pid");
    const { poll, told, hears } = workerWith([{ ...program(`echo $$ > '${pidFile}'`, `echo '${LINK}'`, "exec sleep 20"), openFlowIds: ["flow-1"] }, answer]);
    await poll();
    await hears("awaiting_code");
    await poll();
    await vi.waitFor(() => expect(isAlive(Number(linesOf(pidFile)[0]))).toBe(false), { timeout: 4_000 });
    expect(told).toHaveLength(1);
  });

  it("is asked about once at a time, however slowly the control plane answers", async () => {
    let polls = 0;
    const { manager } = workerWith([]);
    const slow = createWorkerOAuthManager(
      {
        pollOAuthFlows: () => Effect.sync(() => void (polls += 1)).pipe(Effect.andThen(Effect.sleep("300 millis")), Effect.as({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [], instances: [] })),
        resolveProviderCredential: (providerId) => Effect.succeed({ providerId, authMode: "oauth" }),
        updateOAuthFlow: () => Effect.void,
      },
      "w1",
      (effect) => void Effect.runPromise(effect),
    );
    const first = Effect.runPromise(slow.pollAndDrive());
    await Effect.runPromise(slow.pollAndDrive());
    await first;
    expect(polls).toBe(1);
    await Effect.runPromise(slow.pollAndDrive());
    expect(polls).toBe(2);
    manager.stopAll();
  });
});

describe("the program of a sign-in", () => {
  /** Starts one that writes down its own pid and that of what it starts in the background, and then goes on like this. */
  const signingIn = async (...then: ReadonlyArray<string>) => {
    const pidFile = join(tempDir(), "pid");
    const driven = workerWith([program("trap '' TERM", "sleep 20 &", `echo "$$ $!" > '${pidFile}'`, ...then)]);
    await driven.poll();
    await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()).toBeTruthy(), { timeout: 4_000 });
    const [pid = 0, helper = 0] = readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
    return { ...driven, pid, helper };
  };

  // Without a guard, the program of a worker that was killed stayed for ever, with what it had started.
  // @spec INV-DISPATCH-084
  it("is not left behind when the worker stops, nor what it started, though they ignore SIGTERM", async () => {
    const { manager, pid, helper } = await signingIn("wait");
    expect(guardsOf(pid)).toHaveLength(1);
    manager.stopAll();
    await vi.waitFor(() => expect([isAlive(pid), isAlive(helper), ...guardsOf(pid)]).toEqual([false, false]), { timeout: 2_000 });
  });

  // It was waited for until whatever held its output had ended, and the sign-in was given up after five minutes.
  it.each([
    ["exit 0", "authenticated"],
    ["exit 1", "failed"],
  ])("has ended though something it started stays, such as a browser: %s, %s", async (end, status) => {
    const { hears, pid, helper } = await signingIn(end);
    await hears(status);
    expect(guardsOf(pid)).toEqual([]);
    expect(isAlive(helper)).toBe(true);
    process.kill(helper, "SIGKILL");
  });

  // spawn throws at once for a program that is no program. That escaped from the poll and ended the worker, and the
  // sign-in stayed open: the worker that was started again met it at its next poll, and ended again.
  it("fails its sign-in, and not the worker, when it cannot be started", async () => {
    const { poll, hears } = workerWith([starts({ protocol: "claude-agent-rpc", binaryPath: "claude\u0000bad" })]);
    await poll();
    expect(await hears("failed")).toMatchObject({ flowId: "flow-1" });
  });
});

describe("who is signed in", () => {
  /** A machine with a `claude` that says that this account is signed in, and nothing else. */
  const machine = () => {
    const dir = tempDir();
    const calls = join(dir, "calls");
    const signIn = (email: string) => writeFileSync(join(dir, "account"), JSON.stringify({ loggedIn: true, email }));
    signIn("first@example.com");
    fakeProgram(dir, "claude", [`echo "$*" >> '${calls}'`, `cat '${join(dir, "account")}'`]);
    vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
    vi.stubEnv("HOME", dir);
    return { signIn, calls: () => linesOf(calls) };
  };
  const instance = (providerId: string, protocol = "claude-agent-rpc", revision = "1") => ({ providerId, protocol, revision });
  /** The accounts that were told, each as "provider: account". */
  const accounts = (told: ReadonlyArray<Report>) =>
    told.flatMap(({ providerStatuses = [] }) => providerStatuses.map(({ providerId, oauthStatus, oauthAccount }) => `${providerId}: ${oauthAccount ?? oauthStatus}`));

  // A sign-in done in a terminal was seen only once the worker was started again.
  it("is told at first, and again when that or the provider's settings have changed", async () => {
    const { signIn, calls } = machine();
    const again = { instances: [instance("claude")] };
    const { poll, told } = workerWith([again, again, again, { instances: [instance("claude", "claude-agent-rpc", "2")] }], { limits: { lookAgainMs: 0 } });
    const look = async (times: number) => {
      await poll();
      await vi.waitFor(() => expect(calls().filter((call) => call === "auth status")).toHaveLength(times), { timeout: 10_000 });
      // The look is over once its program has been read and the control plane was told.
      await new Promise((resolve) => setTimeout(resolve, 300));
    };
    await look(1);
    await look(2);
    expect(accounts(told)).toEqual(["claude: first@example.com"]);
    signIn("second@example.com");
    await look(3);
    await look(4);
    expect(accounts(told)).toEqual(["claude: first@example.com", "claude: second@example.com", "claude: second@example.com"]);
  });

  it("is not asked at every poll", async () => {
    const { calls } = machine();
    const again = { instances: [instance("claude")] };
    const { poll, told } = workerWith([again, again]);
    await poll();
    await vi.waitFor(() => expect(accounts(told)).toHaveLength(1), { timeout: 10_000 });
    await poll();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(calls().filter((call) => call === "auth status")).toHaveLength(1);
  });

  it("is looked at again after a sign-in, however that ended", async () => {
    const { signIn } = machine();
    const again = { instances: [instance("claude")] };
    const flow = { pendingFlows: [{ flowId: "flow-1", providerId: "claude", protocol: "claude-agent-rpc", authMethod: "oauth", homePath: null, binaryPath: fakeProgram(tempDir(), "login", ["exit 1"]) }] };
    const { poll, told, hears } = workerWith([again, { ...again, ...flow }, again]);
    await poll();
    await vi.waitFor(() => expect(accounts(told)).toHaveLength(1), { timeout: 10_000 });
    signIn("second@example.com");
    await poll();
    await hears("failed");
    await poll();
    await vi.waitFor(() => expect(accounts(told)).toEqual(["claude: first@example.com", "claude: second@example.com"]), { timeout: 10_000 });
  });

  // A machine without the agent said "signed out", and that stood in the workbench though another machine was signed in.
  it("is told only of an agent that this machine has", async () => {
    machine();
    const { poll, told } = workerWith([{ instances: [instance("codex", "codex-app-server"), instance("cursor", "cursor-acp"), instance("openai-compat", "openai-compat"), instance("claude")] }]);
    await poll();
    await vi.waitFor(() => expect(accounts(told)).toEqual(["claude: first@example.com"]), { timeout: 10_000 });
  });

  it("is told of the built-in providers when the control plane is older and does not name any", async () => {
    machine();
    const { poll, told } = workerWith([], { isOlder: true });
    await poll();
    await vi.waitFor(() => expect(accounts(told)).toEqual(["claude: first@example.com"]), { timeout: 10_000 });
  });

  // The program on the PATH is asked about the default home, so its answer is another account's.
  it.each([
    ["a home of its own", () => Effect.succeed({ homePath: "/second-account" })],
    ["a program of its own", () => Effect.succeed({ binaryPath: "/opt/second/claude" })],
    ["settings that could not be read", () => new WorkerClientError({ endpoint: "resolve", status: 503, message: "Busy" })],
  ])("is not told of a provider with %s", async (_, own) => {
    machine();
    const { poll, told } = workerWith([{ instances: [instance("claude-b"), instance("claude")] }], {
      settings: (providerId) => (providerId === "claude-b" ? own() : Effect.succeed({})),
    });
    await poll();
    await vi.waitFor(() => expect(accounts(told)).toEqual(["claude: first@example.com"]), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(accounts(told)).toHaveLength(1);
  });
});
