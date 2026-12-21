import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DEVTOOLS_MCP_PORT,
  LocalInfra,
  LocalRuntimeLive,
  WorktreeState,
  availablePort,
  devtoolsMcpUrlForPort,
  worktreeSuffix,
} from "./index";

const runLocal = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    WorktreeState | LocalInfra
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(LocalRuntimeLive)));

const initTempRepo = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  await exec("git", ["init", "-b", "main", dir]);
  await exec("git", ["-C", dir, "config", "user.email", "test@example.test"]);
  await exec("git", ["-C", dir, "config", "user.name", "Test"]);
  await writeFile(join(dir, ".gitignore"), "state/\n.worktrees/\n");
  await writeFile(
    join(dir, "database.config.json"),
    JSON.stringify({ provider: "postgres", decision: null }) + "\n",
  );
  await exec("git", ["-C", dir, "add", "."]);
  await exec("git", ["-C", dir, "commit", "-m", "init"]);
  return dir;
};

describe("WorktreeState", () => {
  it("computes deterministic worktree suffixes and allocates available ports", async () => {
    expect(worktreeSuffix("/tmp/a")).toBe(worktreeSuffix("/tmp/a"));
    expect(worktreeSuffix("/tmp/a")).not.toBe(worktreeSuffix("/tmp/b"));
    expect(worktreeSuffix("/tmp/a")).toMatch(/^[a-f0-9]{10}$/);

    const port = await Effect.runPromise(availablePort(0));
    expect(port).toBeGreaterThan(1023);
  });

  it("readStatusSnapshot is strictly read-only and exposes devtools MCP metadata", async () => {
    const root = await initTempRepo("local-runtime-status-");
    try {
      const initial = await runLocal(
        Effect.gen(function* () {
          const state = yield* WorktreeState;
          return yield* state.readStatusSnapshot(root, "owner");
        }),
      );
      expect(initial.mode).toBe("local");
      expect(initial.dbProvider).toBe("postgres");
      expect(initial.dbDecision).toBeNull();
      expect(initial.seeded).toBe(false);
      expect(initial.runtime).toBeNull();
      expect(initial.devtoolsMcpPort).toBeNull();
      expect(initial.devtoolsMcpUrl).toBeNull();

      // Confirm state/ directory was NOT created by readStatusSnapshot
      await expect(readFile(join(root, "state/worktree.json"))).rejects.toThrow();

      // Write a runtime manifest with DevTools MCP endpoint and confirm readStatusSnapshot exposes it
      await runLocal(
        Effect.gen(function* () {
          const state = yield* WorktreeState;
          yield* state.writeActiveRuntime(root, {
            version: 1,
            root,
            pid: process.pid,
            api: "http://127.0.0.1:8797",
            web: "http://localhost:3310",
            startedAt: "2026-12-19T12:00:00.000Z",
            devtoolsMcpPort: DEFAULT_DEVTOOLS_MCP_PORT,
            devtoolsMcpUrl: devtoolsMcpUrlForPort(DEFAULT_DEVTOOLS_MCP_PORT),
            dbProvider: "postgres",
            dbSchema: "wt_test",
            workers: ["api", "worker", "mcp"],
          });
        }),
      );

      const running = await runLocal(
        Effect.gen(function* () {
          const state = yield* WorktreeState;
          return yield* state.readStatusSnapshot(root, "owner");
        }),
      );
      expect(running.apiUrl).toBe("http://127.0.0.1:8797");
      expect(running.webUrl).toBe("http://localhost:3310");
      expect(running.devtoolsMcpPort).toBe(4774);
      expect(running.devtoolsMcpUrl).toBe("http://127.0.0.1:4774/mcp");
      expect(running.dbSchema).toBe("wt_test");
      expect(running.workers).toEqual(["api", "worker", "mcp"]);
      expect(running.seeded).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supports legacy runtime.json manifests without optional devtools fields and ignores stale PIDs", async () => {
    const root = await initTempRepo("local-runtime-legacy-");
    try {
      await mkdir(join(root, "state"), { recursive: true });
      await writeFile(
        join(root, "state/runtime.json"),
        JSON.stringify({
          root,
          pid: process.pid,
          api: "http://127.0.0.1:8797",
          web: "http://localhost:3310",
        }),
      );
      const live = await runLocal(
        Effect.gen(function* () {
          const state = yield* WorktreeState;
          return yield* state.readActiveRuntime(root);
        }),
      );
      expect(Option.isSome(live)).toBe(true);

      // Write an unreachable PID (999999) and verify readActiveRuntime returns None
      await writeFile(
        join(root, "state/runtime.json"),
        JSON.stringify({
          root,
          pid: 999999,
          api: "http://127.0.0.1:8797",
          web: "http://localhost:3310",
        }),
      );
      const stale = await runLocal(
        Effect.gen(function* () {
          const state = yield* WorktreeState;
          return yield* state.readActiveRuntime(root);
        }),
      );
      expect(Option.isNone(stale)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("allocates worktree context and rejects copied ownership", async () => {
    const root = await initTempRepo("local-runtime-owner-");
    const other = await initTempRepo("local-runtime-other-");
    try {
      const ctx = await runLocal(
        Effect.gen(function* () {
          const infra = yield* LocalInfra;
          return yield* infra.ensureWorktreeContext(root);
        }),
      );
      expect(ctx.version).toBe(1);
      expect(ctx.schema).toBe(`wt_${ctx.id}`);

      await mkdir(join(other, "state"), { recursive: true });
      await writeFile(
        join(other, "state/worktree.json"),
        await readFile(join(root, "state/worktree.json"), "utf8"),
      );
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const state = yield* WorktreeState;
          return yield* state.readWorktreeContext(other);
        }).pipe(Effect.provide(LocalRuntimeLive)),
      );
      expect(exit._tag).toBe("Failure");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
    }
  });

  // spawner.string collects stdout without checking the exit code, so a failed git command
  // returned "" and repositoryRoot succeeded with an empty path outside any repository.
  it("fails repositoryRoot outside a git repository, with git's own message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "local-runtime-no-repo-"));
    try {
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const state = yield* WorktreeState;
          return yield* state.repositoryRoot(dir);
        }).pipe(Effect.provide(LocalRuntimeLive)),
      );
      expect(exit._tag).toBe("Failure");
      expect(JSON.stringify(exit)).toMatch(/not a git repository/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
