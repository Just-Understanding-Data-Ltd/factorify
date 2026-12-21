import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { buildAgentSubprocessEnv, buildProtocolSpawnSpec, buildSanitizedOAuthEnv, executeOAuthAgentTurn } from "./oauth-adapters";

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("an agent CLI that exits before reading its prompt", () => {
  it("reports the exit instead of crashing the process with EPIPE", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-epipe-"));
    dirs.push(binDir);
    const fake = join(binDir, "claude");
    writeFileSync(fake, "#!/bin/sh\nexit 3\n");
    chmodSync(fake, 0o755);

    const result = await Effect.runPromise(
      executeOAuthAgentTurn(
        {
          sessionId: "s-epipe",
          protocol: "claude-agent-rpc",
          providerId: "claude-test",
          model: "sonnet",
          // Far larger than a pipe buffer, so the write is still pending when the child exits.
          prompt: "x".repeat(4 * 1024 * 1024),
          workspacePath: binDir,
          timeoutMs: 20_000,
        },
        { PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: binDir },
      ),
    );

    expect(result.exitCode).toBe(3);
    expect(result.events.map((e) => e._tag)).toContain("TurnFailed");
  });
});

// The worker's own credentials (control-plane bearer, R2 keys, ElevenLabs key) were copied into
// every agent and login CLI's environment, where a prompt-injected agent could read and use them.
describe("agent and login CLI environments", () => {
  const host = {
    PATH: "/usr/bin",
    HOME: "/Users/op",
    FACTORIFY_WORKER_TOKEN: "worker-bearer",
    R2_ACCESS_KEY_ID: "r2-id",
    R2_SECRET_ACCESS_KEY: "r2-secret",
    ELEVENLABS_API_KEY: "eleven",
    ANTHROPIC_API_KEY: "ambient",
  };
  const leaked = ["FACTORIFY_WORKER_TOKEN", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "ELEVENLABS_API_KEY", "ANTHROPIC_API_KEY"];

  it("never carry the worker's own secrets", () => {
    const login = buildSanitizedOAuthEnv(host);
    const turn = buildAgentSubprocessEnv({ protocol: "codex-app-server" }, host);
    for (const env of [login, turn]) {
      for (const key of leaked) expect(env[key], key).toBeUndefined();
      expect(env.PATH).toBe("/usr/bin");
      expect(env.HOME).toBe("/Users/op");
    }
  });
});

// A Codex resume or fork turn dropped --sandbox read-only and --model, so it ran with whatever
// the copied ~/.codex/config.toml said (danger-full-access on the Studio) and the default model.
describe("Codex resume and fork turns", () => {
  const base = { sessionId: "s1", protocol: "codex-app-server" as const, providerId: "codex", prompt: "Go", workspacePath: "/tmp/w" };
  it("stay read-only and keep the chosen model", () => {
    for (const fork of [false, true]) {
      const spec = buildProtocolSpawnSpec({ ...base, model: "codex:gpt-5.5", nativeSessionId: "th_1", fork });
      expect(spec.args.slice(0, 3)).toEqual(["exec", fork ? "fork" : "resume", "th_1"]);
      expect(spec.args).toContain('sandbox_mode="read-only"');
      expect(spec.args[spec.args.indexOf('sandbox_mode="read-only"') - 1]).toBe("-c");
      expect(spec.args[spec.args.indexOf("--model") + 1]).toBe("gpt-5.5");
      expect(spec.args.at(-1)).toBe("Go");
    }
  });
});
