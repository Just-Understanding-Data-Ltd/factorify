import { randomBytes } from "node:crypto";
import { Context, Duration, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { Scope } from "effect/Scope";
import { assertLocalEndpoint } from "@tx-agent-kit/runtime";
import {
  LocalRuntimeError,
  LockError,
  ProcessFailedError,
  ReadinessTimeoutError,
  WorktreeOwnershipError,
  causeMessage,
  isPlatformNotFound,
} from "./errors.ts";
import {
  POSTGRES_BINDINGS,
  WorktreeState,
  availablePort,
  type DatabaseProvider,
  type RepositoryIdentity,
  type SharedStorage,
  type WorktreeContext,
  type WorktreePostgres,
} from "./state.ts";
import {
  ProcessSupervisor,
  storageProcessEnvironment,
  withFileLock,
} from "./process.ts";

const StorageHealthSchema = Schema.Struct({
  service: Schema.String,
  protocol: Schema.Number,
  project: Schema.String,
  root: Schema.String,
  pid: Schema.Int,
});

export interface LocalStorageEnv {
  readonly WORKTREE_ID: string;
  readonly LOCAL_STORAGE_URL: string;
  readonly LOCAL_STORAGE_TOKEN: string;
}

export const postgresConnectionVariable = (
  binding: string,
  target: "local" | "remote" = "local",
): string =>
  target === "local"
    ? `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`
    : `POSTGRES_${binding}_URL`;

const isPidRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export interface LocalInfraService {
  readonly withSharedLock: <A, E, R>(
    root: string,
    name: string,
    action: (identity: RepositoryIdentity) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | LockError | LocalRuntimeError, R>;
  readonly registeredContexts: (
    root: string,
  ) => Effect.Effect<readonly WorktreeContext[], LocalRuntimeError>;
  readonly ensureWorktreeContext: (
    root: string,
  ) => Effect.Effect<
    WorktreeContext,
    WorktreeOwnershipError | LockError | LocalRuntimeError
  >;
  readonly checkSharedStorageHealth: (
    storage: SharedStorage,
  ) => Effect.Effect<boolean, never>;
  readonly ensureSharedStorage: (
    root: string,
    removing?: boolean,
  ) => Effect.Effect<
    SharedStorage & { readonly context: WorktreeContext },
    WorktreeOwnershipError | LockError | LocalRuntimeError | ProcessFailedError
  >;
  readonly localStorageEnvironment: (
    root: string,
  ) => Effect.Effect<
    LocalStorageEnv,
    WorktreeOwnershipError | LockError | LocalRuntimeError | ProcessFailedError
  >;
  readonly configureLocalPostgresEnv: (
    root: string,
  ) => Effect.Effect<
    Readonly<Record<string, string>>,
    WorktreeOwnershipError | LocalRuntimeError | ProcessFailedError
  >;
  readonly waitForLocalEndpoint: (
    url: string,
    worktreeId: string,
    timeoutMs?: number,
    path?: string,
  ) => Effect.Effect<void, ReadinessTimeoutError>;
  readonly ensureLocalInfra: (
    root: string,
  ) => Effect.Effect<
    {
      readonly provider: DatabaseProvider;
      readonly context: WorktreeContext;
      readonly storage: SharedStorage;
    },
    WorktreeOwnershipError | LockError | LocalRuntimeError | ProcessFailedError
  >;
}

export class LocalInfra extends Context.Service<
  LocalInfra,
  LocalInfraService
>()("@tx-agent-kit/local-runtime/infra/LocalInfra") {
  static readonly Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const state = yield* WorktreeState;
      const processes = yield* ProcessSupervisor;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const http = yield* HttpClient.HttpClient;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const touchGuardFile = (
        filePath: string,
      ): Effect.Effect<void, LocalRuntimeError> =>
        Effect.scoped(
          fs.open(filePath, { flag: "a", mode: 0o600 }).pipe(
            Effect.asVoid,
            Effect.mapError(
              (error) =>
                new LocalRuntimeError({
                  code: "FS_OPEN_FAILED",
                  message: `Failed to touch lock guard ${filePath}: ${error.message}`,
                }),
            ),
          ),
        );

      const withSharedLock = <A, E, R>(
        root: string,
        name: string,
        action: (identity: RepositoryIdentity) => Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | LockError | LocalRuntimeError, R> =>
        Effect.scoped(
          Effect.gen(function* () {
            const identity = yield* state.repositoryIdentity(root);
            yield* fs
              .makeDirectory(identity.shared, { recursive: true, mode: 0o700 })
              .pipe(
                Effect.mapError(
                  (error) =>
                    new LocalRuntimeError({
                      code: "FS_MKDIR_FAILED",
                      message: `Failed to create ${identity.shared}: ${error.message}`,
                    }),
                ),
              );
            const guard = path.join(identity.shared, `${name}.guard`);
            yield* touchGuardFile(guard);
            yield* withFileLock(guard, {
              staleMs: 30_000,
              timeoutMs: 60_000,
              retryDelayMs: 150,
            });
            return yield* action(identity);
          }),
        );

      const registeredContexts = (
        root: string,
      ): Effect.Effect<readonly WorktreeContext[], LocalRuntimeError> =>
        Effect.gen(function* () {
          const identity = yield* state.repositoryIdentity(root);
          const dir = path.join(identity.shared, "worktrees");
          const entries = yield* fs.readDirectory(dir).pipe(
            Effect.catch((error) =>
              isPlatformNotFound(error)
                ? Effect.succeed<ReadonlyArray<string>>([])
                : Effect.fail(
                    new LocalRuntimeError({
                      code: "FS_READDIR_FAILED",
                      message: `Failed to read ${dir}: ${error.message}`,
                    }),
                  ),
            ),
          );
          const verified: WorktreeContext[] = [];
          for (const file of entries) {
            if (!/^[a-f0-9]{24}\.json$/.test(file)) continue;
            const raw = yield* fs
              .readFileString(path.join(dir, file), "utf8")
              .pipe(Effect.catch(() => Effect.succeed("")));
            if (!raw) continue;
            const candidate = yield* Schema.decodeEffect(
              Schema.fromJsonString(
                Schema.Struct({
                  id: Schema.String,
                  root: Schema.String,
                  token: Schema.String,
                }),
              ),
            )(raw).pipe(Effect.catch(() => Effect.succeed(undefined)));
            if (!candidate) continue;
            const actualOpt = yield* state
              .readWorktreeContext(candidate.root)
              .pipe(
                Effect.catch(() => Effect.succeed(Option.none<WorktreeContext>())),
              );
            const actual = Option.getOrUndefined(actualOpt);
            if (
              actual &&
              actual.id === candidate.id &&
              actual.token === candidate.token
            ) {
              verified.push(actual);
            }
          }
          return verified;
        });

      const writeRegistryEntry = (
        registryDir: string,
        context: WorktreeContext,
      ): Effect.Effect<void, LocalRuntimeError> =>
        Effect.gen(function* () {
          yield* fs
            .makeDirectory(registryDir, { recursive: true, mode: 0o700 })
            .pipe(
              Effect.mapError(
                (error) =>
                  new LocalRuntimeError({
                    code: "FS_MKDIR_FAILED",
                    message: `Failed to create ${registryDir}: ${error.message}`,
                  }),
              ),
            );
          const target = path.join(registryDir, `${context.id}.json`);
          const temp = `${target}.${Buffer.from(randomBytes(6)).toString("hex")}.tmp`;
          yield* fs
            .writeFileString(temp, `${JSON.stringify(context)}\n`, {
              mode: 0o600,
              flag: "wx",
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new LocalRuntimeError({
                    code: "FS_WRITE_FAILED",
                    message: `Failed to write ${temp}: ${error.message}`,
                  }),
              ),
            );
          yield* fs.rename(temp, target).pipe(
            Effect.tapError(() =>
              fs.remove(temp, { force: true }).pipe(Effect.ignore),
            ),
            Effect.mapError(
              (error) =>
                new LocalRuntimeError({
                  code: "FS_RENAME_FAILED",
                  message: `Failed to register worktree ${target}: ${error.message}`,
                }),
            ),
          );
        });

      const ensureWorktreeContext = (
        root: string,
      ): Effect.Effect<
        WorktreeContext,
        WorktreeOwnershipError | LockError | LocalRuntimeError
      > =>
        Effect.gen(function* () {
          yield* state.assertWorktreeAvailable(root);
          return yield* withSharedLock(root, "registry", (identity) =>
            Effect.gen(function* () {
              yield* state.assertWorktreeAvailable(root);
              const registryDir = path.join(identity.shared, "worktrees");
              const existingOpt = yield* state.readWorktreeContext(root);
              if (Option.isSome(existingOpt)) {
                yield* writeRegistryEntry(registryDir, existingOpt.value);
                return existingOpt.value;
              }
              const contexts = yield* registeredContexts(root);
              const used = new Set<number>();
              for (const entry of contexts) {
                used.add(entry.ports.api);
                used.add(entry.ports.web);
                used.add(entry.ports.dispatcher);
              }
              const allocate = (preferred: number) =>
                Effect.gen(function* () {
                  let candidate = preferred;
                  while (used.has(candidate)) candidate += 1;
                  let port = yield* availablePort(candidate);
                  while (used.has(port)) {
                    port = yield* availablePort(0);
                  }
                  used.add(port);
                  return port;
                });

              const id = Buffer.from(randomBytes(12)).toString("hex");
              const api = yield* allocate(8797);
              const web = yield* allocate(3310);
              const dispatcher = yield* allocate(14311);
              const value: WorktreeContext = {
                version: 1,
                id,
                project: identity.project,
                root: identity.root,
                primary: identity.primary,
                prefix: `tx-${identity.project}-${id}`,
                schema: `wt_${id}`,
                token: Buffer.from(randomBytes(32)).toString("hex"),
                ports: { api, web, dispatcher },
              };
              yield* state.writeWorktreeContext(identity.root, value);
              yield* writeRegistryEntry(registryDir, value);
              return value;
            }),
          );
        });

      const checkSharedStorageHealth = (
        storage: SharedStorage,
      ): Effect.Effect<boolean, never> =>
        Effect.gen(function* () {
          const target = new URL("/health", storage.url).toString();
          const response = yield* http
            .execute(HttpClientRequest.get(target))
            .pipe(Effect.timeout(Duration.millis(1500)));
          if (response.status < 200 || response.status >= 300) return false;
          const health = yield* HttpClientResponse.schemaBodyJson(
            StorageHealthSchema,
          )(response);
          return (
            health.service === "tx-worktree-storage" &&
            health.protocol === 1 &&
            health.project === storage.project &&
            health.root === storage.root &&
            health.pid === storage.pid
          );
        }).pipe(Effect.catch(() => Effect.succeed(false)));

      const spawnDetachedStorageDaemon = (
        identity: RepositoryIdentity,
        preferredPort: string,
      ): Effect.Effect<number, LocalRuntimeError> =>
        Effect.gen(function* () {
          const serverEntry = path.join(
            identity.primary,
            "scripts/worktree/storage-server.ts",
          );
          const tsxLoader = path.join(
            identity.primary,
            "node_modules/tsx/dist/loader.mjs",
          );
          const cmd = ChildProcess.make(
            process.execPath,
            [
              "--import",
              tsxLoader,
              serverEntry,
              identity.primary,
              preferredPort,
            ],
            {
              cwd: identity.primary,
              detached: true,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
              env: storageProcessEnvironment(process.env),
              extendEnv: false,
            },
          );
          // Spawn inside a manual scope where we unref and intentionally detach the shared daemon.
          const pid = yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawner.spawn(cmd).pipe(
                Effect.mapError(
                  (error) =>
                    new LocalRuntimeError({
                      code: "STORAGE_SPAWN_FAILED",
                      message: `Failed to start shared storage daemon: ${error.message}`,
                    }),
                ),
              );
              yield* handle.unref.pipe(Effect.ignore);
              return Number(handle.pid);
            }),
          );
          return pid;
        });

      const ensureSharedStorage = (
        root: string,
        removing = false,
      ): Effect.Effect<
        SharedStorage & { readonly context: WorktreeContext },
        WorktreeOwnershipError | LockError | LocalRuntimeError | ProcessFailedError
      > =>
        Effect.gen(function* () {
          const contextOpt = removing
            ? yield* state.readWorktreeContext(root)
            : Option.some(yield* ensureWorktreeContext(root));
          const context = Option.getOrUndefined(contextOpt);
          if (!context) {
            return yield* new WorktreeOwnershipError({
                root,
                message: "Missing worktree storage ownership",
              });
          }

          return yield* withSharedLock(root, "storage", (identity) =>
            Effect.gen(function* () {
              const existingOpt = yield* state.readSharedStorage(root);
              const existing = Option.getOrUndefined(existingOpt);
              if (existing && (yield* checkSharedStorageHealth(existing))) {
                return { ...existing, context };
              }
              if (existing && isPidRunning(existing.pid)) {
                return yield* new LocalRuntimeError({
                    code: "STORAGE_UNHEALTHY",
                    message:
                      "Shared storage process is alive but unhealthy; inspect it before restarting",
                  });
              }
              // Delegate spawning to scripts/infra.ts ensure or direct daemon start.
              const preferredPort = existing
                ? new URL(existing.url).port || "0"
                : "0";
              const daemonPid = yield* spawnDetachedStorageDaemon(
                identity,
                preferredPort,
              );
              const deadline = Date.now() + 45_000;
              while (Date.now() < deadline) {
                const currentOpt = yield* state.readSharedStorage(root);
                const current = Option.getOrUndefined(currentOpt);
                if (
                  current &&
                  (current.pid === daemonPid || isPidRunning(current.pid)) &&
                  (yield* checkSharedStorageHealth(current))
                ) {
                  return { ...current, context };
                }
                yield* Effect.sleep(Duration.millis(150));
              }
              return yield* new LocalRuntimeError({
                  code: "STORAGE_TIMEOUT",
                  message:
                    "Shared storage readiness timed out; inspect state/shared/storage.log in the primary checkout",
                });
            }),
          );
        });

      const localStorageEnvironment = (
        root: string,
      ): Effect.Effect<
        LocalStorageEnv,
        WorktreeOwnershipError | LockError | LocalRuntimeError | ProcessFailedError
      > =>
        ensureSharedStorage(root).pipe(
          Effect.map((storage) => ({
            WORKTREE_ID: storage.context.id,
            LOCAL_STORAGE_URL: storage.url,
            LOCAL_STORAGE_TOKEN: storage.context.token,
          })),
        );

      const configureLocalPostgresEnv = (
        root: string,
      ): Effect.Effect<
        Readonly<Record<string, string>>,
        WorktreeOwnershipError | LocalRuntimeError | ProcessFailedError
      > =>
        Effect.gen(function* () {
          const selection = yield* state.readDatabaseSelection(root);
          if (selection.provider !== "postgres") return {};
          let ownedOpt: Option.Option<WorktreePostgres> =
            yield* state.readWorktreePostgres(root);
          if (Option.isNone(ownedOpt)) {
            // Invoke the repository's Postgres provisioner without duplicating SQL/Docker logic.
            yield* processes.runCommand(
              "pnpm",
              ["exec", "tsx", "scripts/infra.ts", "ensure"],
              { cwd: root, stderrOnly: true },
            );
            ownedOpt = yield* state.readWorktreePostgres(root);
          }
          const owned = Option.getOrUndefined(ownedOpt);
          if (!owned) {
            return yield* new LocalRuntimeError({
                code: "POSTGRES_NOT_PROVISIONED",
                message:
                  "Run pnpm infra:ensure to create this worktree's local Postgres schemas",
              });
          }
          for (const binding of POSTGRES_BINDINGS) {
            const url = owned.urls[binding];
            if (url) {
              process.env[postgresConnectionVariable(binding, "local")] = url;
              process.env[postgresConnectionVariable(binding, "remote")] = url;
            }
          }
          return owned.urls;
        });

      const waitForLocalEndpoint = (
        url: string,
        worktreeId: string,
        timeoutMs = 45_000,
        endpointPath = "/api/health",
      ): Effect.Effect<void, ReadinessTimeoutError> =>
        Effect.gen(function* () {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const check = yield* Effect.tryPromise({
              try: () => assertLocalEndpoint(url, worktreeId, endpointPath),
              catch: (cause) =>
                new ReadinessTimeoutError({
                  label: "local-endpoint",
                  url,
                  message: causeMessage(cause),
                }),
            }).pipe(Effect.result);
            if (check._tag === "Success") return;
            yield* Effect.sleep(Duration.millis(200));
          }
          return yield* new ReadinessTimeoutError({
              label: "local-endpoint",
              url,
              message: `Development API at ${url} did not become ready within ${timeoutMs}ms.`,
            });
        });

      const ensureLocalInfra = (
        root: string,
      ): Effect.Effect<
        {
          readonly provider: DatabaseProvider;
          readonly context: WorktreeContext;
          readonly storage: SharedStorage;
        },
        WorktreeOwnershipError | LockError | LocalRuntimeError | ProcessFailedError
      > =>
        Effect.gen(function* () {
          const context = yield* ensureWorktreeContext(root);
          const selection = yield* state.readDatabaseSelection(root);
          if (selection.provider === "postgres") {
            yield* configureLocalPostgresEnv(root);
          }
          const storage = yield* ensureSharedStorage(root);
          yield* processes.runCommand("pnpm", ["db:migrate:local"], {
            cwd: root,
            stderrOnly: true,
          });
          return {
            provider: selection.provider,
            context,
            storage,
          };
        });

      return {
        withSharedLock,
        registeredContexts,
        ensureWorktreeContext,
        checkSharedStorageHealth,
        ensureSharedStorage,
        localStorageEnvironment,
        configureLocalPostgresEnv,
        waitForLocalEndpoint,
        ensureLocalInfra,
      };
    }),
  );
}

export type LocalInfraScope = Scope;
