import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import type { JsonObject } from "@tx-agent-kit/runtime";
import { stripJsonc } from "@tx-agent-kit/runtime/json";
import {
  LocalRuntimeError,
  LockError,
  ProcessFailedError,
  ReadinessTimeoutError,
  WorktreeOwnershipError,
} from "./errors.ts";
import { LocalInfra } from "./infra.ts";
import { ProcessSupervisor } from "./process.ts";
import { LocalSeed } from "./seed.ts";
import {
  DEFAULT_DEVTOOLS_MCP_PORT,
  WorktreeState,
  availablePort,
  devtoolsMcpUrlForPort,
  localStateDir,
  type DevelopmentRuntime,
} from "./state.ts";

const WORKER_APPS = ["api", "worker", "mcp"] as const;

export interface StartDevRuntimeOptions {
  readonly root?: string | undefined;
  readonly skipSeed?: boolean | undefined;
}

const isJsonObject = (
  value: Schema.Json | undefined,
): value is JsonObject =>
  value !== undefined &&
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value);

const rewriteWranglerConfig = (
  rawText: string,
  sourcePath: string,
  suffix: string,
  varsOverlay: Readonly<Record<string, string>>,
  path: Path.Path,
): Effect.Effect<string, LocalRuntimeError> =>
  Effect.gen(function* () {
    const parsed = yield* Schema.decodeEffect(
      Schema.fromJsonString(Schema.JsonObject),
    )(stripJsonc(rawText)).pipe(
      Effect.mapError(
        (error) =>
          new LocalRuntimeError({
            code: "INVALID_WRANGLER_CONFIG",
            message: `Failed to parse ${sourcePath}: ${error.message}`,
          }),
      ),
    );

    const config: Record<string, Schema.Json> = { ...parsed };
    delete config.$schema;
    delete config.env;

    const baseDir = path.dirname(sourcePath);
    if (typeof config.name === "string") {
      config.name = `${config.name}-${suffix}`;
    }
    if (typeof config.main === "string") {
      config.main = path.resolve(baseDir, config.main);
    }

    const existingVars: JsonObject = isJsonObject(config.vars)
      ? config.vars
      : {};
    const mergedVars: Record<string, Schema.Json> = {
      ...existingVars,
      ...varsOverlay,
    };
    if (typeof mergedVars.NATIVE_DISPATCH_QUEUE === "string" && mergedVars.NATIVE_DISPATCH_QUEUE.length > 0) {
      mergedVars.NATIVE_DISPATCH_QUEUE = `${mergedVars.NATIVE_DISPATCH_QUEUE}-${suffix}`;
    }
    config.vars = mergedVars;

    if (isJsonObject(config.assets)) {
      const assets: Record<string, Schema.Json> = { ...config.assets };
      if (typeof assets.directory === "string") {
        assets.directory = path.resolve(baseDir, assets.directory);
      }
      config.assets = assets;
    }

    if (Array.isArray(config.d1_databases)) {
      config.d1_databases = config.d1_databases.map((entry) => {
        if (!isJsonObject(entry)) return entry;
        const db: Record<string, Schema.Json> = { ...entry };
        if (typeof db.migrations_dir === "string") {
          db.migrations_dir = path.resolve(baseDir, db.migrations_dir);
        }
        if (typeof db.migrations_pattern === "string") {
          db.migrations_pattern = path.resolve(baseDir, db.migrations_pattern);
        }
        return db;
      });
    }

    if (Array.isArray(config.services)) {
      config.services = config.services.map((entry) => {
        if (!isJsonObject(entry)) return entry;
        const svc: Record<string, Schema.Json> = { ...entry };
        if (typeof svc.service === "string") {
          svc.service = `${svc.service}-${suffix}`;
        }
        return svc;
      });
    }

    if (Array.isArray(config.workflows)) {
      config.workflows = config.workflows.map((entry) => {
        if (!isJsonObject(entry)) return entry;
        const wf: Record<string, Schema.Json> = { ...entry };
        if (typeof wf.name === "string") {
          wf.name = `${wf.name}-${suffix}`;
        }
        if (typeof wf.script_name === "string") {
          wf.script_name = `${wf.script_name}-${suffix}`;
        }
        return wf;
      });
    }

    if (isJsonObject(config.queues)) {
      const queues: Record<string, Schema.Json> = { ...config.queues };
      if (Array.isArray(queues.producers)) {
        queues.producers = queues.producers.map((entry) => {
          if (!isJsonObject(entry)) return entry;
          const q: Record<string, Schema.Json> = { ...entry };
          if (typeof q.queue === "string") {
            q.queue = `${q.queue}-${suffix}`;
          }
          return q;
        });
      }
      if (Array.isArray(queues.consumers)) {
        queues.consumers = queues.consumers.map((entry) => {
          if (!isJsonObject(entry)) return entry;
          const q: Record<string, Schema.Json> = { ...entry };
          if (typeof q.queue === "string") {
            q.queue = `${q.queue}-${suffix}`;
          }
          if (typeof q.dead_letter_queue === "string") {
            q.dead_letter_queue = `${q.dead_letter_queue}-${suffix}`;
          }
          return q;
        });
      }
      config.queues = queues;
    }

    return JSON.stringify(config);
  });

export interface DevRuntimeService {
  readonly startDevRuntime: (
    options?: StartDevRuntimeOptions,
  ) => Effect.Effect<
    void,
    | LocalRuntimeError
    | WorktreeOwnershipError
    | LockError
    | ProcessFailedError
    | ReadinessTimeoutError
  >;
}

export class DevRuntime extends Context.Service<
  DevRuntime,
  DevRuntimeService
>()("@tx-agent-kit/local-runtime/dev/DevRuntime") {
  static readonly Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const state = yield* WorktreeState;
      const processes = yield* ProcessSupervisor;
      const infra = yield* LocalInfra;
      const seed = yield* LocalSeed;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const startDevRuntime = (
        options: StartDevRuntimeOptions = {},
      ): Effect.Effect<
        void,
        | LocalRuntimeError
        | WorktreeOwnershipError
        | LockError
        | ProcessFailedError
        | ReadinessTimeoutError
      > =>
        Effect.scoped(
          Effect.gen(function* () {
            const root = options.root ?? (yield* state.repositoryRoot());
            const context = yield* infra.ensureWorktreeContext(root);
            const database = yield* state.readDatabaseSelection(root);
            const execution = yield* state.readExecutionConfiguration(root);
            const { LOCAL_STORAGE_TOKEN: storageToken, ...storageVars } =
              yield* infra.localStorageEnvironment(root);
            yield* infra.configureLocalPostgresEnv(root);

            // Serialize concurrent `pnpm dev` launches before checking runtime,
            // seeding, or building. Uses a dedicated `state/dev` lock so the
            // child `cli dev seed` process can acquire and release `state`
            // without deadlocking against its parent.
            yield* processes
              .acquireDirectoryLock(path.join(root, "state/dev"), {
                staleMs: 10_000,
                timeoutMs: 1_000,
                unlockOnProcessExit: true,
              })
              .pipe(
                Effect.catchTag("LockError", (lockError) =>
                  Effect.gen(function* () {
                    const active = yield* state.readActiveRuntime(root);
                    if (Option.isSome(active)) {
                      return yield* new LocalRuntimeError({
                        code: "ALREADY_RUNNING",
                        message:
                          "This worktree already has an active development runtime.",
                      });
                    }
                    return yield* lockError;
                  }),
                ),
              );

            const active = yield* state.readActiveRuntime(root);
            if (Option.isSome(active)) {
              return yield* new LocalRuntimeError({
                  code: "ALREADY_RUNNING",
                  message:
                    "This worktree already has an active development runtime.",
                });
            }

            yield* seed.ensureDevVars(root);

            if (!options.skipSeed) {
              yield* processes.runCommand(
                "pnpm",
                ["--silent", "cli", "dev", "seed", "--all"],
                { cwd: root, stderrOnly: true },
              );
            }

            const providerStateDir = localStateDir(root, database.provider);
            yield* processes.acquireDirectoryLock(path.join(root, "state"), {
              staleMs: 10_000,
              timeoutMs: 10_000,
              unlockOnProcessExit: true,
            });

            const webIndexPath = path.join(root, "apps/web/dist/index.html");
            const webBuilt = yield* fs
              .exists(webIndexPath)
              .pipe(Effect.catch(() => Effect.succeed(false)));
            if (!webBuilt) {
              yield* processes.runCommand("pnpm", ["build"], { cwd: root });
            }

            const apiPort = context.ports.api;
            const webPort = context.ports.web;
            const api = `http://127.0.0.1:${apiPort}`;
            const web = `http://localhost:${webPort}`;
            const devtoolsMcpPort = yield* availablePort(
              DEFAULT_DEVTOOLS_MCP_PORT,
            );
            const devtoolsMcpUrl = devtoolsMcpUrlForPort(devtoolsMcpPort);

            const configsDir = path.join(providerStateDir, "runtime/dev");
            yield* fs
              .makeDirectory(configsDir, { recursive: true, mode: 0o700 })
              .pipe(
                Effect.mapError(
                  (error) =>
                    new LocalRuntimeError({
                      code: "FS_MKDIR_FAILED",
                      message: `Failed to create ${configsDir}: ${error.message}`,
                    }),
                ),
              );

            let localVars = yield* fs
              .readFileString(path.join(root, "apps/api/.dev.vars"), "utf8")
              .pipe(
                Effect.mapError(
                  (error) =>
                    new LocalRuntimeError({
                      code: "DEV_VARS_MISSING",
                      message: `Failed to read apps/api/.dev.vars: ${error.message}`,
                    }),
                ),
              );

            localVars =
              localVars.replace(/^LOCAL_STORAGE_TOKEN=.*\n?/m, "") +
              `\nLOCAL_STORAGE_TOKEN=${storageToken}\n`;

            if (process.env.NATIVE_BRIDGE_SECRET) {
              if (/[\r\n]/.test(process.env.NATIVE_BRIDGE_SECRET)) {
                return yield* new LocalRuntimeError({
                    code: "INVALID_SECRET",
                    message: "Invalid bridge secret format",
                  });
              }
              localVars =
                localVars.replace(/^NATIVE_BRIDGE_SECRET=.*\n?/m, "") +
                `\nNATIVE_BRIDGE_SECRET=${process.env.NATIVE_BRIDGE_SECRET}\n`;
            }

            if (!/^AUTH_SECRET=.+$/m.test(localVars)) {
              return yield* new LocalRuntimeError({
                  code: "MISSING_AUTH_SECRET",
                  message: "Local authentication secret is missing.",
                });
            }

            yield* fs
              .writeFileString(path.join(configsDir, ".dev.vars"), localVars, {
                mode: 0o600,
              })
              .pipe(
                Effect.mapError(
                  (error) =>
                    new LocalRuntimeError({
                      code: "FS_WRITE_FAILED",
                      message: `Failed to write runtime .dev.vars: ${error.message}`,
                    }),
                ),
              );

            const varsOverlay: Record<string, string> = {
              ...storageVars,
              TEMPORAL_ENABLED: String(execution.temporal === true),
              ...(execution.temporal === true
                ? {
                    NATIVE_DISPATCHER_URL: `http://127.0.0.1:${context.ports.dispatcher}`,
                  }
                : {}),
              APP_URL: web,
              LOCAL_EXTERNAL_EFFECTS:
                process.env.LOCAL_EXTERNAL_EFFECTS ?? "false",
              ENABLED_MODULES: process.env.LOCAL_MODULES ?? "",
              SYSTEM_ADMIN_EMAILS: process.env.LOCAL_SYSTEM_ADMIN_EMAILS ?? "",
            };

            const configPaths: string[] = [];
            for (const app of WORKER_APPS) {
              const sourcePath = path.join(root, `apps/${app}/wrangler.jsonc`);
              const raw = yield* fs.readFileString(sourcePath, "utf8").pipe(
                Effect.mapError(
                  (error) =>
                    new LocalRuntimeError({
                      code: "FS_READ_FAILED",
                      message: `Failed to read ${sourcePath}: ${error.message}`,
                    }),
                ),
              );
              const rewritten = yield* rewriteWranglerConfig(
                raw,
                sourcePath,
                context.id,
                varsOverlay,
                path,
              );
              const outPath = path.join(configsDir, `${app}.json`);
              yield* fs
                .writeFileString(outPath, rewritten, { mode: 0o600 })
                .pipe(
                  Effect.mapError(
                    (error) =>
                      new LocalRuntimeError({
                        code: "FS_WRITE_FAILED",
                        message: `Failed to write ${outPath}: ${error.message}`,
                      }),
                  ),
                );
              configPaths.push(outPath);
            }

            const childEnv: Record<string, string> = {
              API_URL: api,
              APP_URL: web,
              EFFECT_UI_DEVTOOLS_PORT: String(devtoolsMcpPort),
            };

            const workers = yield* processes.spawnSupervised(
              "workers",
              "pnpm",
              [
                "exec",
                "wrangler",
                "dev",
                ...configPaths.flatMap((cfgPath) => ["--config", cfgPath]),
                "--port",
                String(apiPort),
                "--inspector-port",
                "0",
                "--persist-to",
                providerStateDir,
              ],
              { cwd: root, env: childEnv },
            );

            const webProc = yield* processes.spawnSupervised(
              "web",
              "pnpm",
              [
                "--filter",
                "@tx-agent-kit/web",
                "exec",
                "vite",
                "--host",
                "127.0.0.1",
                "--port",
                String(webPort),
                "--strictPort",
              ],
              { cwd: root, env: childEnv },
            );

            yield* infra.waitForLocalEndpoint(api, context.id, 45_000);

            const manifest: DevelopmentRuntime = {
              version: 1,
              root,
              pid: process.pid,
              api,
              web,
              startedAt: new Date().toISOString(),
              devtoolsMcpPort,
              devtoolsMcpUrl,
              dbProvider: database.provider,
              dbSchema:
                database.provider === "postgres" ? context.schema : undefined,
              workers: [...WORKER_APPS],
            };

            yield* Effect.acquireRelease(
              state.writeActiveRuntime(root, manifest),
              () => state.removeActiveRuntime(root).pipe(Effect.ignore),
            );

            yield* Effect.sync(() => {
              process.stdout.write(
                `Web: ${web} | API: ${api} | MCP: ${web}/mcp | DevTools MCP: ${devtoolsMcpUrl} | CLI attaches to this worktree. Arize Phoenix is opt-in (pnpm phoenix:up).\n`,
              );
            });

            // Wait until any supervised child exits (or SIGINT/SIGTERM interrupts this scope).
            const firstExit = yield* Effect.raceFirst(
              workers.waitExit.pipe(
                Effect.map((code) => ({ label: workers.label, code })),
              ),
              webProc.waitExit.pipe(
                Effect.map((code) => ({ label: webProc.label, code })),
              ),
            );

            if (firstExit.code !== 0) {
              return yield* new ProcessFailedError({
                  program: firstExit.label,
                  exitCode: firstExit.code,
                  message: `${firstExit.label} stopped with exit code ${firstExit.code}`,
                });
            }
          }),
        );

      return { startDevRuntime };
    }),
  );
}
