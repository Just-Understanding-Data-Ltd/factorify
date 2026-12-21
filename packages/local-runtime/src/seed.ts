import { randomBytes } from "node:crypto";
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import { Pool } from "pg";
import {
  LocalRuntimeError,
  LockError,
  WorktreeOwnershipError,
  causeMessage,
  isPlatformAlreadyExists,
  isPlatformNotFound,
} from "./errors.ts";
import {
  POSTGRES_BINDINGS,
  WorktreeState,
  localStateDir,
  type RepositoryIdentity,
} from "./state.ts";
import { ProcessSupervisor } from "./process.ts";

export const LOCAL_PERSONAS = ["owner", "admin", "member"] as const;
export type LocalPersona = (typeof LOCAL_PERSONAS)[number];

export interface SeedPersonaOutcome {
  readonly persona: LocalPersona;
  readonly email: string;
  readonly organization: string | null;
  readonly workspace: string | null;
}

export interface ResetLocalOutcome {
  readonly reset: true;
  readonly root: string;
}

export const isLocalPersona = (value: string): value is LocalPersona =>
  value === "owner" || value === "admin" || value === "member";

const SharedPostgresSchema = Schema.Struct({
  container: Schema.String,
  root: Schema.String,
  project: Schema.String,
  base: Schema.String,
});
type SharedPostgres = typeof SharedPostgresSchema.Type;

const WORKTREE_SCHEMA_RE = /^wt_[a-f0-9]{24}$/;

export type PostgresResetExecutor = (
  connectionString: string,
  statements: readonly string[],
) => Effect.Effect<void, LocalRuntimeError>;

/**
 * Build deterministic SQL statements to drop and recreate an isolated worktree
 * schema inside one of the shared local Postgres databases.
 */
export function postgresResetStatements(
  schema: string,
  role: string,
  database: string,
): readonly string[] {
  return [
    `DROP SCHEMA IF EXISTS "${schema}" CASCADE`,
    `CREATE SCHEMA "${schema}" AUTHORIZATION "${role}"`,
    `ALTER ROLE "${role}" IN DATABASE ${database} SET search_path TO "${schema}"`,
  ];
}

const verifySharedPostgres = (
  server: SharedPostgres,
  identity: RepositoryIdentity,
): Effect.Effect<SharedPostgres, WorktreeOwnershipError> => {
  let validOrigin = false;
  try {
    const origin = new URL(server.base);
    validOrigin =
      (origin.protocol === "postgres:" || origin.protocol === "postgresql:") &&
      origin.hostname === "127.0.0.1" &&
      origin.username === "postgres" &&
      /^[a-f0-9]{64}$/.test(origin.password) &&
      (origin.pathname === "" || origin.pathname === "/") &&
      origin.search === "" &&
      origin.hash === "";
  } catch {
    validOrigin = false;
  }

  const valid =
    server.project === identity.project &&
    server.root === identity.primary &&
    server.container === `tx-edge-shared-${identity.project}` &&
    validOrigin;

  return valid
    ? Effect.succeed(server)
    : Effect.fail(
        new WorktreeOwnershipError({
          root: identity.root,
          message: "Invalid shared Postgres ownership",
        }),
      );
};

const defaultPostgresResetExecutor: PostgresResetExecutor = (
  connectionString,
  statements,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new Pool({
              connectionString,
              max: 1,
              connectionTimeoutMillis: 5_000,
              statement_timeout: 15_000,
              lock_timeout: 3_000,
            }),
        ),
        (client) =>
          Effect.tryPromise({
            try: () => client.end(),
            catch: () => undefined,
          }).pipe(Effect.ignore),
      );
      for (const sql of statements) {
        yield* Effect.tryPromise({
          try: () => pool.query(sql),
          catch: (cause) =>
            new LocalRuntimeError({
              code: "POSTGRES_RESET_FAILED",
              message: `Failed to reset worktree Postgres schema: ${causeMessage(cause)}`,
            }),
        });
      }
    }),
  );

export interface LocalSeedService {
  readonly ensureDevVars: (
    root: string,
  ) => Effect.Effect<string, LocalRuntimeError>;
  readonly resetLocalState: (
    root: string,
    confirmed: boolean,
  ) => Effect.Effect<
    ResetLocalOutcome,
    LocalRuntimeError | LockError | WorktreeOwnershipError
  >;
  readonly runSeedPersonas: <E, R = never>(
    root: string,
    personas: readonly LocalPersona[],
    seedPersona: (
      persona: LocalPersona,
    ) => Effect.Effect<SeedPersonaOutcome, E, R>,
  ) => Effect.Effect<readonly SeedPersonaOutcome[], E | LocalRuntimeError, R>;
}

export class LocalSeed extends Context.Service<LocalSeed, LocalSeedService>()(
  "@tx-agent-kit/local-runtime/seed/LocalSeed",
) {
  static readonly makeLayer = (
    executePostgresReset: PostgresResetExecutor = defaultPostgresResetExecutor,
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
      const state = yield* WorktreeState;
      const processes = yield* ProcessSupervisor;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const ensureDevVars = (
        root: string,
      ): Effect.Effect<string, LocalRuntimeError> =>
        Effect.gen(function* () {
          const apiDir = path.join(root, "apps/api");
          yield* fs
            .makeDirectory(apiDir, { recursive: true, mode: 0o755 })
            .pipe(
              Effect.mapError(
                (error) =>
                  new LocalRuntimeError({
                    code: "FS_MKDIR_FAILED",
                    message: `Failed to ensure ${apiDir}: ${error.message}`,
                  }),
              ),
            );
          const varsPath = path.join(apiDir, ".dev.vars");
          const exists = yield* fs.exists(varsPath).pipe(
            Effect.mapError(
              (error) =>
                new LocalRuntimeError({
                  code: "FS_ACCESS_FAILED",
                  message: `Failed to check ${varsPath}: ${error.message}`,
                }),
            ),
          );
          if (!exists) {
            const secret = Buffer.from(randomBytes(32)).toString("hex");
            yield* fs
              .writeFileString(varsPath, `AUTH_SECRET=${secret}\n`, {
                mode: 0o600,
                flag: "wx",
              })
              .pipe(
                Effect.catch((error) =>
                  isPlatformAlreadyExists(error)
                    ? Effect.void
                    : Effect.fail(
                        new LocalRuntimeError({
                          code: "FS_WRITE_FAILED",
                          message: `Failed to initialize ${varsPath}: ${error.message}`,
                        }),
                      ),
                ),
              );
          }
          return varsPath;
        });

      const resetWorktreePostgresSchemas = (
        root: string,
      ): Effect.Effect<void, LocalRuntimeError | WorktreeOwnershipError> =>
        Effect.gen(function* () {
          const ownedOpt = yield* state.readWorktreePostgres(root);
          if (Option.isNone(ownedOpt)) return;
          const owned = ownedOpt.value;
          if (
            !WORKTREE_SCHEMA_RE.test(owned.schema) ||
            owned.role !== owned.schema
          ) {
            return yield* new WorktreeOwnershipError({
              root,
              message: "Invalid worktree database schema ownership",
            });
          }

          const identity = yield* state.repositoryIdentity(root);
          const sharedPath = path.join(identity.shared, "postgres.json");
          const rawServer = yield* fs.readFileString(sharedPath, "utf8").pipe(
            Effect.mapError((error) =>
              isPlatformNotFound(error)
                ? new LocalRuntimeError({
                    code: "SHARED_POSTGRES_MISSING",
                    message:
                      "Shared Postgres descriptor is missing; run pnpm infra:ensure before resetting.",
                  })
                : new LocalRuntimeError({
                    code: "FS_READ_FAILED",
                    message: `Failed to read ${sharedPath}: ${error.message}`,
                  }),
            ),
          );

          const decoded = yield* Schema.decodeEffect(
            Schema.fromJsonString(SharedPostgresSchema),
          )(rawServer).pipe(
            Effect.mapError(
              (error) =>
                new LocalRuntimeError({
                  code: "INVALID_JSON",
                  message: `Invalid state/shared/postgres.json: ${error.message}`,
                }),
            ),
          );

          const server = yield* verifySharedPostgres(decoded, identity);
          const base = server.base.replace(/\/$/, "");

          for (const binding of POSTGRES_BINDINGS) {
            const database = binding.toLowerCase();
            yield* executePostgresReset(
              `${base}/${database}`,
              postgresResetStatements(owned.schema, owned.role, database),
            );
          }
        });

      const assertRuntimeStopped = (
        root: string,
      ): Effect.Effect<void, LocalRuntimeError> =>
        Effect.gen(function* () {
          const active = yield* state.readActiveRuntime(root);
          if (Option.isSome(active)) {
            return yield* new LocalRuntimeError({
              code: "RUNTIME_ACTIVE",
              message:
                "Stop this worktree's active development runtime before resetting local data.",
            });
          }
        });

      const resetLocalState = (
        root: string,
        confirmed: boolean,
      ): Effect.Effect<
        ResetLocalOutcome,
        LocalRuntimeError | LockError | WorktreeOwnershipError
      > =>
        Effect.gen(function* () {
          if (!confirmed) {
            return yield* new LocalRuntimeError({
              code: "CONFIRMATION_REQUIRED",
              message: "Use --yes to reset this worktree's local data.",
            });
          }
          yield* assertRuntimeStopped(root);

          const selection = yield* state.readDatabaseSelection(root);
          const providerDir = localStateDir(root, selection.provider);
          yield* fs
            .makeDirectory(providerDir, { recursive: true, mode: 0o700 })
            .pipe(
              Effect.mapError(
                (error) =>
                  new LocalRuntimeError({
                    code: "FS_MKDIR_FAILED",
                    message: `Failed to create ${providerDir}: ${error.message}`,
                  }),
              ),
            );
          yield* Effect.scoped(
            Effect.gen(function* () {
              // Lock ordering matches DevRuntime: state/dev -> state.
              yield* processes.acquireDirectoryLock(
                path.join(root, "state/dev"),
                {
                  staleMs: 10_000,
                  timeoutMs: 15_000,
                },
              );
              yield* processes.acquireDirectoryLock(path.join(root, "state"), {
                staleMs: 10_000,
                timeoutMs: 15_000,
              });
              yield* assertRuntimeStopped(root);

              if (selection.provider === "postgres") {
                yield* resetWorktreePostgresSchemas(root);
              }

              yield* fs
                .remove(path.join(providerDir, "v3"), {
                  recursive: true,
                  force: true,
                })
                .pipe(
                  Effect.mapError(
                    (error) =>
                      new LocalRuntimeError({
                        code: "FS_REMOVE_FAILED",
                        message: `Failed to remove local persistence dir: ${error.message}`,
                      }),
                  ),
                );
              for (const persona of LOCAL_PERSONAS) {
                yield* fs
                  .remove(path.join(providerDir, `${persona}-context.json`), {
                    force: true,
                  })
                  .pipe(
                    Effect.mapError(
                      (error) =>
                        new LocalRuntimeError({
                          code: "FS_REMOVE_FAILED",
                          message: `Failed to remove ${persona} context: ${error.message}`,
                        }),
                    ),
                  );
              }
            }),
          );
          return { reset: true as const, root };
        });

      const runSeedPersonas = <E, R = never>(
        root: string,
        personas: readonly LocalPersona[],
        seedPersona: (
          persona: LocalPersona,
        ) => Effect.Effect<SeedPersonaOutcome, E, R>,
      ): Effect.Effect<readonly SeedPersonaOutcome[], E | LocalRuntimeError, R> =>
        Effect.gen(function* () {
          yield* ensureDevVars(root);
          const results: SeedPersonaOutcome[] = [];
          for (const persona of personas) {
            const outcome = yield* seedPersona(persona);
            results.push(outcome);
          }
          return results;
        });

      return {
        ensureDevVars,
        resetLocalState,
        runSeedPersonas,
      };
    }),
  );

  static readonly Live = this.makeLayer();
}
