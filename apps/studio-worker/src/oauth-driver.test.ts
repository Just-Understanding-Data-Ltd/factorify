import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerOAuthManager, probeLocalProviderOAuthStatuses } from "./oauth-driver";

describe("worker OAuth manager", () => {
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

  // agy has no sign-in status command; the probe ran `agy --version` and reported any installed
  // agy as signed in, so the workbench showed it ready when it was signed out.
  it("reports an installed agy as unknown, not signed in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-probe-"));
    try {
      for (const [name, body] of [
        ["agy", "echo 'agy 1.2.3'"],
        ["claude", "exit 1"],
      ] as const) {
        writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(dir, name), 0o755);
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
