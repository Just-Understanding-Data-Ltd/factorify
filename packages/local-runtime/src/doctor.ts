import { Context, Duration, Effect, FileSystem, Layer, Option, Path } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { assertLocalEndpoint } from "@tx-agent-kit/runtime";
import { LocalRuntimeError, WorktreeOwnershipError } from "./errors.ts";
import { LocalInfra } from "./infra.ts";
import { WorktreeState, type RuntimeStatusSnapshot } from "./state.ts";

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  readonly id: string;
  readonly status: DoctorCheckStatus;
  readonly message: string;
  readonly detail?: string | undefined;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly root: string;
  readonly checks: readonly DoctorCheck[];
  readonly summary: {
    readonly pass: number;
    readonly warn: number;
    readonly fail: number;
  };
  readonly snapshot: RuntimeStatusSnapshot;
}

export interface LocalDoctorService {
  readonly runDoctor: (
    root: string,
  ) => Effect.Effect<DoctorReport, WorktreeOwnershipError | LocalRuntimeError>;
}

export class LocalDoctor extends Context.Service<
  LocalDoctor,
  LocalDoctorService
>()("@tx-agent-kit/local-runtime/doctor/LocalDoctor") {
  static readonly Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const state = yield* WorktreeState;
      const infra = yield* LocalInfra;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const http = yield* HttpClient.HttpClient;

      const probeUrlReachable = (url: string): Effect.Effect<boolean, never> =>
        http
          .execute(HttpClientRequest.get(url))
          .pipe(
            Effect.timeout(Duration.millis(1500)),
            Effect.map((response) => response.status > 0 && response.status < 500),
            Effect.catch(() => Effect.succeed(false)),
          );

      const runDoctor = (
        root: string,
      ): Effect.Effect<
        DoctorReport,
        WorktreeOwnershipError | LocalRuntimeError
      > =>
        Effect.gen(function* () {
          // 100% read-only diagnostics: never mutate DB, locks, or files.
          const checks: DoctorCheck[] = [];
          const snapshot = yield* state.readStatusSnapshot(root, "owner");

          checks.push(
            snapshot.dbDecision === null
              ? {
                  id: "database-config",
                  status: "warn",
                  message: `Database preset is ${snapshot.dbProvider}, but user decision is undecided.`,
                  detail:
                    "Run pnpm scaffold:database postgres|d1 or pnpm run setup after choosing.",
                }
              : {
                  id: "database-config",
                  status: "pass",
                  message: `Database configured: ${snapshot.dbProvider} (decision: ${snapshot.dbDecision}).`,
                },
          );

          checks.push(
            snapshot.worktree
              ? {
                  id: "worktree-context",
                  status: "pass",
                  message: `Worktree ${snapshot.worktree.id} registered (api=${snapshot.worktree.ports.api}, web=${snapshot.worktree.ports.web}).`,
                }
              : {
                  id: "worktree-context",
                  status: "warn",
                  message:
                    "Worktree state/worktree.json has not been initialized yet.",
                  detail: "Run pnpm infra:ensure or pnpm dev to initialize.",
                },
          );

          const devVarsExists = yield* fs
            .exists(path.join(root, "apps/api/.dev.vars"))
            .pipe(Effect.catch(() => Effect.succeed(false)));
          checks.push(
            devVarsExists
              ? {
                  id: "dev-vars",
                  status: "pass",
                  message: "apps/api/.dev.vars exists.",
                }
              : {
                  id: "dev-vars",
                  status: "warn",
                  message: "apps/api/.dev.vars not yet generated.",
                  detail: "Created automatically by pnpm cli dev seed or pnpm dev.",
                },
          );

          if (snapshot.dbProvider === "postgres") {
            const pgOpt = yield* state
              .readWorktreePostgres(root)
              .pipe(Effect.result);
            if (pgOpt._tag === "Failure") {
              checks.push({
                id: "postgres-manifest",
                status: "fail",
                message: pgOpt.failure.message,
              });
            } else if (Option.isSome(pgOpt.success)) {
              checks.push({
                id: "postgres-manifest",
                status: "pass",
                message: `Worktree Postgres schema ${pgOpt.success.value.schema} configured on ${pgOpt.success.value.container}.`,
              });
            } else {
              checks.push({
                id: "postgres-manifest",
                status: "warn",
                message: "Worktree Postgres schemas are not provisioned yet.",
                detail: "Run pnpm infra:ensure to provision schemas and apply migrations.",
              });
            }
          }

          const storageResult = yield* state
            .readSharedStorage(root)
            .pipe(Effect.result);
          if (storageResult._tag === "Failure") {
            checks.push({
              id: "shared-storage",
              status: "fail",
              message: storageResult.failure.message,
            });
          } else if (Option.isSome(storageResult.success)) {
            const healthy = yield* infra.checkSharedStorageHealth(
              storageResult.success.value,
            );
            checks.push(
              healthy
                ? {
                    id: "shared-storage",
                    status: "pass",
                    message: `Shared storage healthy at ${storageResult.success.value.url}.`,
                  }
                : {
                    id: "shared-storage",
                    status: "warn",
                    message: `Shared storage manifest found (${storageResult.success.value.url}) but daemon is not responding.`,
                    detail: "Run pnpm infra:ensure to restart shared storage.",
                  },
            );
          } else {
            checks.push({
              id: "shared-storage",
              status: "warn",
              message: "Shared KV/R2 storage daemon is not running.",
              detail: "Run pnpm infra:ensure or pnpm dev to start it.",
            });
          }

          checks.push(
            snapshot.seeded
              ? {
                  id: "local-seed",
                  status: "pass",
                  message: `Local owner seeded (org=${snapshot.organization}, workspace=${snapshot.workspace}).`,
                }
              : {
                  id: "local-seed",
                  status: "warn",
                  message: "Local owner persona has not been seeded yet.",
                  detail: "Run pnpm cli dev seed to seed local personas.",
                },
          );

          const { runtime, worktree } = snapshot;
          if (runtime && worktree) {
            const apiHealthy = yield* Effect.tryPromise({
              try: () => assertLocalEndpoint(runtime.api, worktree.id),
              catch: () =>
                new LocalRuntimeError({
                  code: "API_UNHEALTHY",
                  message: "API health probe failed",
                }),
            }).pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
            checks.push(
              apiHealthy
                ? {
                    id: "dev-runtime",
                    status: "pass",
                    message: `Development runtime active (API ${runtime.api}, Web ${runtime.web}).`,
                  }
                : {
                    id: "dev-runtime",
                    status: "fail",
                    message: `Runtime PID ${runtime.pid} is alive, but ${runtime.api}/api/health did not match worktree ${worktree.id}.`,
                  },
            );
            if (snapshot.devtoolsMcpUrl) {
              const devtoolsReachable = yield* probeUrlReachable(
                snapshot.devtoolsMcpUrl,
              );
              checks.push(
                devtoolsReachable
                  ? {
                      id: "devtools-mcp",
                      status: "pass",
                      message: `Effect UI DevTools MCP reachable at ${snapshot.devtoolsMcpUrl}.`,
                    }
                  : {
                      id: "devtools-mcp",
                      status: "warn",
                      message: `DevTools MCP configured at ${snapshot.devtoolsMcpUrl} (waiting for web dev server).`,
                    },
              );
            }
          } else {
            checks.push({
              id: "dev-runtime",
              status: "warn",
              message: "No active development runtime in this worktree.",
              detail: "Run pnpm dev to launch Workers + Web + DevTools MCP.",
            });
          }

          const pass = checks.filter((c) => c.status === "pass").length;
          const warn = checks.filter((c) => c.status === "warn").length;
          const fail = checks.filter((c) => c.status === "fail").length;

          return {
            ok: fail === 0,
            root,
            checks,
            summary: { pass, warn, fail },
            snapshot,
          };
        });

      return { runDoctor };
    }),
  );
}
