import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkerClientError } from "./client";
import { createWorkerOAuthManager, probeLocalProviderOAuthStatuses } from "./oauth-driver";
import { fakeProgram } from "./test-support";

const drive = (flow: { readonly protocol: string; readonly binaryPath: string | null }) => {
  const updates: Array<{ readonly flowId?: string; readonly status?: string; readonly signInUrl?: string | null; readonly detailMessage?: string | null }> = [];
  let polls = 0;
  const manager = createWorkerOAuthManager(
    {
      pollOAuthFlows: () => {
        polls += 1;
        const pendingFlows = polls === 1 ? [{ flowId: "flow-1", providerId: "p", authMethod: "oauth", homePath: null, ...flow }] : [];
        return Effect.succeed({ pendingFlows, submittedCodes: [], cancelledFlowIds: [] });
      },
      resolveProviderCredential: (providerId) => Effect.succeed({ providerId, authMode: "oauth" }),
      updateOAuthFlow: (update) => Effect.sync(() => void updates.push(update)),
    },
    "w1",
    (effect) => void Effect.runPromise(effect),
  );
  return { manager, updates };
};

describe("a provider's sign-in", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("names the command to run when it needs somebody at the worker", async () => {
    const { manager, updates } = drive({ protocol: "opencode-acp", binaryPath: null });
    await Effect.runPromise(manager.pollAndDrive());
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ status: "failed" });
    expect(updates[0]?.detailMessage).toContain("opencode auth login");
  });

  // One list of sites served every provider, so a program could show an operator a link to another vendor's.
  it("shows only links on the provider's own sites", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-login-"));
    vi.stubEnv("PATH", "/usr/bin:/bin");
    vi.stubEnv("HOME", dir);
    try {
      const binaryPath = fakeProgram(dir, "login", [
        "echo 'https://claude.ai/x https://evil-cursor.com/x https://cursor.com.evil.example/x https://www.cursor.com/loginDeepControl?a=1'",
        "sleep 1",
      ]);
      const { manager, updates } = drive({ protocol: "cursor-acp", binaryPath });
      await Effect.runPromise(manager.pollAndDrive());
      await vi.waitFor(() => expect(updates).toContainEqual(expect.objectContaining({ status: "awaiting_code" })), { timeout: 10_000 });
      manager.stopAll();
      expect(updates.flatMap(({ signInUrl }) => (signInUrl ? [signInUrl] : []))).toEqual(["https://www.cursor.com/loginDeepControl?a=1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("worker OAuth manager", () => {
  it("leaves no login program behind when the worker stops, nor what it started, though they ignore SIGTERM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-login-"));
    vi.stubEnv("PATH", "/usr/bin:/bin");
    vi.stubEnv("HOME", dir);
    const pidFile = join(dir, "pid");
    try {
      const binaryPath = fakeProgram(dir, "login", ["trap '' TERM", "sleep 20 &", `echo "$$ $!" > '${pidFile}'`, "wait"]);
      const { manager } = drive({ protocol: "cursor-acp", binaryPath });
      await Effect.runPromise(manager.pollAndDrive());
      await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()).toBeTruthy(), { timeout: 4_000 });
      const pids = readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
      expect(pids).toHaveLength(2);
      manager.stopAll();
      for (const pid of pids) await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2_000 });
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  // spawn throws synchronously for an invalid binary path, which escaped pollAndDrive as a
  // defect: the interval's `void runPromise(...)` rejected unhandled and the worker exited, and
  // the flow stayed pending, so the restarted worker crashed again on its next poll.
  it("a login CLI that cannot be spawned fails its flow instead of crashing the poll", async () => {
    const updates: Array<{ readonly flowId?: string; readonly status?: string }> = [];
    const client = {
      pollOAuthFlows: () =>
        Effect.succeed({
          pendingFlows: [
            {
              flowId: "flow-1",
              providerId: "claude",
              protocol: "claude-agent-rpc",
              authMethod: "oauth",
              binaryPath: "claude\u0000bad",
              homePath: null,
            },
          ],
          submittedCodes: [],
          cancelledFlowIds: [],
        }),
      resolveProviderCredential: (providerId: string) => Effect.succeed({ providerId, authMode: "oauth" as const }),
      updateOAuthFlow: (payload: { readonly flowId?: string; readonly status?: string }) =>
        Effect.sync(() => {
          updates.push(payload);
        }),
    };
    const manager = createWorkerOAuthManager(client, "w1", (effect) => void Effect.runPromise(effect));
    const exit = await Effect.runPromiseExit(manager.pollAndDrive());
    manager.stopAll();
    expect(exit._tag).toBe("Success");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(updates).toContainEqual(expect.objectContaining({ flowId: "flow-1", status: "failed" }));
  });
});

describe("provider sign-in status probe", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // The probe asks the program on the PATH about the default home, so its answer is another account's.
  it.each([
    ["a home of its own", { homePath: "/second-account" }],
    ["a program of its own", { binaryPath: "/opt/second/claude" }],
    ["settings that could not be read", "unreadable"],
  ] as const)("does not give the default account's state to a provider with %s", async (_, own) => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-probe-"));
    fakeProgram(dir, "claude", [`echo '{"loggedIn":true,"email":"first@example.com"}'`]);
    vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
    vi.stubEnv("HOME", dir);
    try {
      const reportOf = async (settings: { readonly homePath?: string; readonly binaryPath?: string } | "unreadable") => {
        const told: Array<{ readonly providerId: string; readonly oauthAccount?: string | null }> = [];
        const manager = createWorkerOAuthManager(
          {
            pollOAuthFlows: () => Effect.succeed({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [] }),
            resolveProviderCredential: (providerId) =>
              providerId !== "claude"
                ? Effect.succeed({ providerId, authMode: "oauth" })
                : settings === "unreadable"
                  ? new WorkerClientError({ endpoint: "resolve", status: 503, message: "Busy" })
                  : Effect.succeed({ providerId, authMode: "oauth", ...settings }),
            updateOAuthFlow: ({ providerStatuses = [] }) => Effect.sync(() => void told.push(...providerStatuses)),
          },
          "w1",
          (effect) => void Effect.runPromise(effect),
        );
        await Effect.runPromise(manager.reportStatuses());
        manager.stopAll();
        return told;
      };
      expect(await reportOf({})).toContainEqual(expect.objectContaining({ providerId: "claude", oauthAccount: "first@example.com" }));
      const told = await reportOf(own);
      expect(told.map(({ providerId }) => providerId)).toContain("codex");
      expect(told.map(({ providerId }) => providerId)).not.toContain("claude");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // agy has no sign-in status command; the probe ran `agy --version` and reported any installed
  // agy as signed in, so the workbench showed it ready when it was signed out.
  it("reports an installed agy as unknown, not signed in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-probe-"));
    try {
      for (const [name, body] of [
        ["agy", "echo 'agy 1.2.3'"],
        ["claude", "exit 1"],
      ] as const) {
        fakeProgram(dir, name, [body]);
      }
      vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
      vi.stubEnv("HOME", dir);
      const statuses = await Effect.runPromise(probeLocalProviderOAuthStatuses());
      expect(statuses.find((s) => s.providerId === "agy")?.oauthStatus).toBe("unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
