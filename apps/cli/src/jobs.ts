import { Duration, Effect, FileSystem, Path, Schema } from "effect";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  publishDomainEvent,
  resolveTenant,
  sendPendingEmails,
  sweepAutomations,
  sweepCampaigns,
  type Actor,
} from "@tx-agent-kit/application";
import {
  LocalInfra,
  LocalRuntimeError,
  ProcessSupervisor,
  WorktreeState,
  localStateDir,
  worktreeSuffix,
  type LocalRuntimeFailure,
} from "@tx-agent-kit/local-runtime";
import {
  eventWorkflowId,
  localDatabaseEnv,
  openDatabaseEnv,
  type DomainError,
  type EdgeEnv,
  type PlatformEnv,
} from "@tx-agent-kit/runtime";
import { stripJsonc } from "@tx-agent-kit/runtime/json";
import { disposeWithTimeout, localFailure, type LocalApp } from "./local";

const WorkerWranglerConfigSchema = Schema.Struct({
  name: Schema.String,
  compatibility_date: Schema.String,
  compatibility_flags: Schema.optional(Schema.Array(Schema.String)),
  d1_databases: Schema.optional(
    Schema.Array(
      Schema.Struct({
        binding: Schema.String,
        database_id: Schema.String,
      }),
    ),
  ),
  hyperdrive: Schema.optional(
    Schema.Array(
      Schema.Struct({
        binding: Schema.String,
      }),
    ),
  ),
  workflows: Schema.Array(
    Schema.Struct({
      binding: Schema.String,
      name: Schema.String,
      class_name: Schema.String,
    }),
  ),
  vars: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  queues: Schema.Struct({
    producers: Schema.NonEmptyArray(
      Schema.Struct({
        binding: Schema.String,
        queue: Schema.String,
      }),
    ),
  }),
});

interface DrainLocalJobsInput {
  readonly app: LocalApp;
  readonly env: EdgeEnv;
  readonly actor: Actor;
  readonly context: {
    readonly tenantId?: string | undefined;
  };
  readonly disposeRuntime?: () => Effect.Effect<void, never>;
}

export const drainLocalJobs = (
  root: string,
  local: DrainLocalJobsInput,
): Effect.Effect<
  {
    readonly completed: number;
    readonly nativePending: number;
    readonly sent: number;
  },
  LocalRuntimeFailure | DomainError,
  WorktreeState | LocalInfra | ProcessSupervisor | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const state = yield* WorktreeState;
    const infra = yield* LocalInfra;
    const processes = yield* ProcessSupervisor;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const database = yield* state.readDatabaseSelection(root);
    const rows = yield* local.app.execute(
      "listJobs",
      { tenantId: local.context.tenantId },
      local.actor,
    );

    const outputDir = path.join(root, "state/runtime/jobs");
    yield* processes.runCommand(
      "pnpm",
      [
        "exec",
        "wrangler",
        "deploy",
        "--dry-run",
        "--config",
        "apps/worker/wrangler.jsonc",
        "--outdir",
        outputDir,
      ],
      { cwd: root, stderrOnly: true },
    );

    const rawConfig = yield* fs
      .readFileString(path.join(root, "apps/worker/wrangler.jsonc"), "utf8")
      .pipe(
        Effect.mapError(
          (error) =>
            new LocalRuntimeError({
              code: "FS_READ_FAILED",
              message: `Failed to read worker wrangler.jsonc: ${error.message}`,
            }),
        ),
      );
    const config = yield* Schema.decodeEffect(
      Schema.fromJsonString(WorkerWranglerConfigSchema),
    )(stripJsonc(rawConfig)).pipe(
      Effect.mapError(
        (error) =>
          new LocalRuntimeError({
            code: "INVALID_WRANGLER_CONFIG",
            message: `Invalid worker wrangler.jsonc: ${error.message}`,
          }),
      ),
    );

    const suffix = worktreeSuffix(root);
    const settings: Record<string, string> = {};
    if (local.env.AUTH_SECRET) settings.AUTH_SECRET = local.env.AUTH_SECRET;
    if (local.env.ENABLED_MODULES) {
      settings.ENABLED_MODULES = local.env.ENABLED_MODULES;
    }

    if (local.disposeRuntime) {
      yield* local.disposeRuntime();
    }

    const postgresUrls = yield* infra.configureLocalPostgresEnv(root);
    const persistencePath = path.join(
      localStateDir(root, database.provider),
      "v3",
    );

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* Effect.acquireRelease(
          Effect.try({
            try: () =>
              new Miniflare(
                convertV4MiniflareOptions({
                  compatibilityDate: config.compatibility_date,
                  compatibilityFlags: [...(config.compatibility_flags ?? [])],
                  modules: true,
                  scriptPath: path.join(outputDir, "index.js"),
                  name: `${config.name}-${suffix}`,
                  d1Databases: Object.fromEntries(
                    (config.d1_databases ?? []).map((d) => [
                      d.binding,
                      d.database_id,
                    ]),
                  ),
                  hyperdrives: Object.fromEntries(
                    (config.hyperdrive ?? []).map((d) => [
                      d.binding,
                      postgresUrls[d.binding] ??
                        process.env[
                          `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${d.binding}`
                        ] ??
                        "",
                    ]),
                  ),
                  resourcePersistencePath: persistencePath,
                  workflows: Object.fromEntries(
                    config.workflows.map((w) => [
                      w.binding,
                      {
                        name: `${w.name}-${suffix}`,
                        className: w.class_name,
                      },
                    ]),
                  ),
                  bindings: { ...config.vars, ...settings },
                  queueProducers: {
                    JOBS: `${config.queues.producers[0].queue}-${suffix}`,
                  },
                }),
              ),
            catch: localFailure("MINIFLARE_INIT_FAILED", "Failed to initialize Miniflare jobs runtime: "),
          }),
          (mf) => disposeWithTimeout(() => mf.dispose()),
        );

        const rawBindings = yield* Effect.tryPromise({
          try: () => runtime.getBindings<PlatformEnv>(),
          catch: localFailure("MINIFLARE_BINDINGS_FAILED", "Failed to read Miniflare bindings: "),
        });

        const dbHandle = yield* Effect.acquireRelease(
          Effect.sync(() =>
            openDatabaseEnv(localDatabaseEnv(rawBindings, { ...postgresUrls })),
          ),
          (handle) => disposeWithTimeout(() => handle.dispose()),
        );
        const bindings = dbHandle.env;

        let completed = 0;
        const nativePending = rows.filter((row) =>
          row.type.startsWith("native."),
        ).length;

        for (const row of rows) {
          if (row.type.startsWith("native.")) continue;
          const id = yield* Effect.tryPromise({
            try: () => eventWorkflowId(row.tenantId, row.id),
            catch: localFailure("DRAIN_FAILED"),
          });
          const { placement } = yield* resolveTenant(bindings, row.tenantId);
          const created = yield* Effect.tryPromise({
            try: () =>
              bindings.EVENTS.create({
                id,
                params: {
                  tenantId: row.tenantId,
                  eventId: row.id,
                  databaseId: placement.databaseId,
                },
              }),
            catch: localFailure("WORKFLOW_CREATE_FAILED"),
          }).pipe(Effect.result);
          const instance =
            created._tag === "Success"
              ? created.success
              : yield* Effect.tryPromise({
                  try: () => bindings.EVENTS.get(id),
                  catch: localFailure("WORKFLOW_GET_FAILED"),
                });
          const until = Date.now() + 15_000;
          const readStatus = () =>
            Effect.tryPromise({
              try: () => instance.status(),
              catch: localFailure("WORKFLOW_STATUS_FAILED"),
            });
          let status = yield* readStatus();
          while (
            !["complete", "errored", "terminated"].includes(status.status) &&
            Date.now() < until
          ) {
            yield* Effect.sleep(Duration.millis(100));
            status = yield* readStatus();
          }
          if (status.status !== "complete") {
            return yield* new LocalRuntimeError({
                code: "WORKFLOW_INCOMPLETE",
                message: `Workflow ${id} is ${status.status}; the event remains retryable.`,
              });
          }
          yield* publishDomainEvent(bindings, row.tenantId, row.id);
          completed += 1;
        }

        const { database: db } = yield* resolveTenant(
          bindings,
          local.context.tenantId ?? "",
        );
        if (bindings.ENABLED_MODULES?.split(",").includes("campaigns")) {
          yield* sweepCampaigns(db);
        }
        if (bindings.ENABLED_MODULES?.split(",").includes("automations")) {
          yield* sweepAutomations(db, bindings);
        }
        const email = yield* sendPendingEmails(db, bindings);
        return { completed, nativePending, sent: email.sent };
      }),
    );
  });
