import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { NodeServices } from "@effect/platform-node";
import { Cause, Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  LocalSeed,
  ProcessSupervisor,
  WorktreeState,
  postgresResetStatements,
  type PostgresResetExecutor,
} from "./index";

const exec = promisify(execFile);

const initTempRepo = async (
  prefix: string,
  provider: "postgres" | "d1" = "postgres",
): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await exec("git", ["init", "-b", "main", dir]);
  await exec("git", ["-C", dir, "config", "user.email", "test@example.test"]);
  await exec("git", ["-C", dir, "config", "user.name", "Test"]);
  await writeFile(join(dir, ".gitignore"), "state/\n.worktrees/\n");
  await writeFile(
    join(dir, "database.config.json"),
    JSON.stringify({ provider, decision: provider }) + "\n",
  );
  await exec("git", ["-C", dir, "add", "."]);
  await exec("git", ["-C", dir, "commit", "-m", "init"]);
  return dir;
};

const makeTestLayer = (executor?: PostgresResetExecutor) => {
  const core = Layer.mergeAll(WorktreeState.Live, ProcessSupervisor.Live).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  return LocalSeed.makeLayer(executor).pipe(Layer.provideMerge(core));
};

describe("LocalSeed.resetLocalState", () => {
  it("refuses reset when readActiveRuntime reports a live dev stack", async () => {
    const root = await initTempRepo("local-runtime-seed-active-", "d1");
    try {
      const layer = makeTestLayer();
      const providerDir = join(root, "state/d1");
      await mkdir(join(providerDir, "v3"), { recursive: true });
      await writeFile(join(providerDir, "v3/marker.txt"), "keep");
      await writeFile(
        join(providerDir, "owner-context.json"),
        JSON.stringify({ email: "owner@example.test", password: "secret" }),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const state = yield* WorktreeState;
          yield* state.writeActiveRuntime(root, {
            version: 1,
            root,
            pid: process.pid,
            api: "http://127.0.0.1:8797",
            web: "http://localhost:3310",
            dbProvider: "d1",
          });
        }).pipe(Effect.provide(layer)),
      );

      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const seed = yield* LocalSeed;
          return yield* seed.resetLocalState(root, true);
        }).pipe(Effect.provide(layer)),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toMatchObject({
          _tag: "LocalRuntimeError",
          code: "RUNTIME_ACTIVE",
        });
      }
      // Local persistence and persona files must remain untouched.
      expect(existsSync(join(providerDir, "v3/marker.txt"))).toBe(true);
      expect(existsSync(join(providerDir, "owner-context.json"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("drops and recreates isolated Postgres schemas across control_db, shard_0, and shard_1", async () => {
    const root = await initTempRepo("local-runtime-seed-pg-", "postgres");
    try {
      const calls: {
        readonly connectionString: string;
        readonly statements: readonly string[];
      }[] = [];
      const executor: PostgresResetExecutor = (connectionString, statements) =>
        Effect.sync(() => {
          calls.push({ connectionString, statements });
        });
      const layer = makeTestLayer(executor);

      const identity = await Effect.runPromise(
        Effect.gen(function* () {
          const state = yield* WorktreeState;
          return yield* state.repositoryIdentity(root);
        }).pipe(Effect.provide(layer)),
      );

      const id = "a".repeat(24);
      const schema = `wt_${id}`;
      const password = "b".repeat(64);
      const adminPassword = "c".repeat(64);
      const token = "d".repeat(64);
      const container = `tx-edge-shared-${identity.project}`;

      await mkdir(identity.shared, { recursive: true });
      await writeFile(
        join(identity.shared, "postgres.json"),
        JSON.stringify({
          container,
          root: identity.primary,
          project: identity.project,
          base: `postgres://postgres:${adminPassword}@127.0.0.1:55432`,
        }),
      );

      await mkdir(join(root, "state/postgres/v3"), { recursive: true });
      await writeFile(
        join(root, "state/postgres/owner-context.json"),
        JSON.stringify({ email: "owner@example.test", password: "secret" }),
      );
      await writeFile(
        join(root, "state/worktree.json"),
        JSON.stringify({
          version: 1,
          id,
          project: identity.project,
          root: identity.root,
          primary: identity.primary,
          prefix: `tx-${identity.project}-${id}`,
          schema,
          token,
          ports: { api: 8797, web: 3310, dispatcher: 14311 },
        }),
      );
      await writeFile(
        join(root, "state/worktree-postgres.json"),
        JSON.stringify({
          version: 2,
          container,
          root: identity.root,
          schema,
          role: schema,
          urls: {
            CONTROL_DB: `postgres://${schema}:${password}@127.0.0.1:55432/control_db`,
            SHARD_0: `postgres://${schema}:${password}@127.0.0.1:55432/shard_0`,
            SHARD_1: `postgres://${schema}:${password}@127.0.0.1:55432/shard_1`,
          },
        }),
      );

      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const seed = yield* LocalSeed;
          return yield* seed.resetLocalState(root, true);
        }).pipe(Effect.provide(layer)),
      );

      expect(outcome).toEqual({ reset: true, root });
      expect(calls).toEqual([
        {
          connectionString: `postgres://postgres:${adminPassword}@127.0.0.1:55432/control_db`,
          statements: postgresResetStatements(schema, schema, "control_db"),
        },
        {
          connectionString: `postgres://postgres:${adminPassword}@127.0.0.1:55432/shard_0`,
          statements: postgresResetStatements(schema, schema, "shard_0"),
        },
        {
          connectionString: `postgres://postgres:${adminPassword}@127.0.0.1:55432/shard_1`,
          statements: postgresResetStatements(schema, schema, "shard_1"),
        },
      ]);
      expect(existsSync(join(root, "state/postgres/v3"))).toBe(false);
      expect(existsSync(join(root, "state/postgres/owner-context.json"))).toBe(
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
