import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it } from "vitest";
import {
  DevRuntime,
  LocalInfra,
  LocalSeed,
  LockError,
  ProcessSupervisor,
  WorktreeState,
  type LocalInfraService,
  type LocalSeedService,
  type ProcessSupervisorService,
  type WorktreeStateService,
} from "./index";

// Replaces only the methods a test exercises; the rest come from the live service.
const override = <I, S extends object>(
  service: Context.Key<I, S>,
  patch: Partial<S>,
): Layer.Layer<I, never, I> =>
  Layer.effect(service, Effect.map(service, (live) => ({ ...live, ...patch })));

// Not LocalRuntimeLive: it contains DevRuntime.Live, and layers are memoised by reference, so
// the DevRuntime under test would be built once with the live services instead of the overrides.
const liveServices = Layer.mergeAll(LocalInfra.Live, LocalSeed.Live).pipe(
  Layer.provideMerge(Layer.mergeAll(WorktreeState.Live, ProcessSupervisor.Live)),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
);

describe("DevRuntime lock ordering", () => {
  it("acquires the directory lock before checking active runtime, seeding, or building", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-runtime-dev-lock-"));
    try {
      const events: string[] = [];

      const stateMock: Partial<WorktreeStateService> = {
        repositoryRoot: () => Effect.succeed(root),
        readDatabaseSelection: () =>
          Effect.succeed({ provider: "d1" as const, decision: "d1" as const }),
        readExecutionConfiguration: () =>
          Effect.succeed({
            version: 1 as const,
            temporal: false,
            environments: {},
          }),
        readActiveRuntime: () => {
          events.push("readActiveRuntime");
          return Effect.succeed(Option.none());
        },
      };

      const infraMock: Partial<LocalInfraService> = {
        ensureWorktreeContext: () =>
          Effect.succeed({
            version: 1 as const,
            id: "a".repeat(24),
            project: "proj",
            root,
            primary: root,
            prefix: "tx-proj-aaaa",
            schema: `wt_${"a".repeat(24)}`,
            token: "b".repeat(64),
            ports: { api: 8797, web: 3310, dispatcher: 14311 },
          }),
        localStorageEnvironment: () =>
          Effect.succeed({
            WORKTREE_ID: "a".repeat(24),
            LOCAL_STORAGE_URL: "http://127.0.0.1:9999",
            LOCAL_STORAGE_TOKEN: "token",
          }),
        configureLocalPostgresEnv: () => Effect.succeed({}),
      };

      const seedMock: Partial<LocalSeedService> = {
        ensureDevVars: () => {
          events.push("ensureDevVars");
          return Effect.succeed(join(root, "apps/api/.dev.vars"));
        },
      };

      let failLock = false;
      const processMock: Partial<ProcessSupervisorService> = {
        acquireDirectoryLock: (dir: string) => {
          events.push(`acquireDirectoryLock:${dir.slice(root.length + 1)}`);
          if (failLock) {
            return Effect.fail(
              new LockError({
                target: dir,
                code: "ELOCKED",
                message: "Lock file is already being held",
              }),
            );
          }
          return Effect.void;
        },
        runCommand: (program: string, args: readonly string[]) => {
          events.push(`runCommand:${program} ${args.join(" ")}`);
          return Effect.void;
        },
      };

      const layer = DevRuntime.Live.pipe(
        Layer.provide(
          Layer.mergeAll(
            override(WorktreeState, stateMock),
            override(LocalInfra, infraMock),
            override(LocalSeed, seedMock),
            override(ProcessSupervisor, processMock),
            NodeServices.layer,
          ),
        ),
        Layer.provide(liveServices),
      );

      // Missing apps/api/.dev.vars terminates cleanly right after build + both locks.
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const dev = yield* DevRuntime;
          return yield* dev.startDevRuntime({ root });
        }).pipe(Effect.provide(layer)),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(events).toEqual([
        "acquireDirectoryLock:state/dev",
        "readActiveRuntime",
        "ensureDevVars",
        "runCommand:pnpm --silent cli dev seed --all",
        "acquireDirectoryLock:state",
        "runCommand:pnpm build",
      ]);

      // Verify lock contention fails before seeding/building ever runs.
      events.length = 0;
      failLock = true;

      const contendedExit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const dev = yield* DevRuntime;
          return yield* dev.startDevRuntime({ root });
        }).pipe(Effect.provide(layer)),
      );

      expect(Exit.isFailure(contendedExit)).toBe(true);
      if (Exit.isFailure(contendedExit)) {
        expect(Cause.squash(contendedExit.cause)).toMatchObject({
          _tag: "LockError",
          code: "ELOCKED",
        });
      }
      // Seeding and building must NOT have executed under lock contention.
      expect(events).toEqual([
        "acquireDirectoryLock:state/dev",
        "readActiveRuntime",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
