import { randomBytes } from "node:crypto";
import { Duration, Effect, FileSystem, Option, Path, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { getPlatformProxy } from "wrangler";
import {
  createApplication,
  operations,
  type Actor,
  type Operation,
  type OperationById,
  type OperationId,
  type OperationResult,
} from "@tx-agent-kit/application";
import {
  LOCAL_PERSONAS,
  LocalInfra,
  LocalRuntimeError,
  LocalSeed,
  ProcessSupervisor,
  WorktreeState,
  causeMessage,
  isLocalPersona,
  localStateDir,
  resolveShutdownTimeoutMs,
  type LocalPersona,
  type LocalRuntimeFailure,
  type ResetLocalOutcome,
  type SeedPersonaOutcome,
} from "@tx-agent-kit/local-runtime";
import {
  assertLocalEndpoint,
  failure,
  localDatabaseEnv,
  openDatabaseEnv,
  type DomainError,
  type JsonValue,
  type EdgeEnv,
  type PlatformEnv,
} from "@tx-agent-kit/runtime";
import {
  RemoteTransportError,
  JsonInputRecordSchema,
  executeInternalRemoteOperation,
} from "./transport";

/** Operation input as the CLI builds it: JSON fields, absent ones left undefined. */
type LocalOperationInput = Readonly<Record<string, JsonValue | undefined>>;

/** What a CLI session runs operations through: the local application, or the worktree API. */
export interface LocalApp {
  readonly execute: <Id extends OperationId>(
    id: Id,
    input: LocalOperationInput,
    actor?: Actor,
  ) => Effect.Effect<OperationById[Id]["output"]["Type"], DomainError>;
}

interface LocalSession {
  readonly app: LocalApp;
  readonly env: EdgeEnv | undefined;
  readonly actor: Actor;
  readonly context: {
    email: string;
    password: string;
    tenantId?: string | undefined;
    workspaceId?: string | undefined;
  };
  readonly save: () => Effect.Effect<void, LocalRuntimeError>;
  readonly disposeRuntime?: () => Effect.Effect<void, never>;
}

/** The catch handler for a rejected promise: a LocalRuntimeError carrying whatever was thrown. */
export const localFailure =
  (code: string, prefix = "") =>
  <C>(cause: C): LocalRuntimeError =>
    new LocalRuntimeError({
      code,
      message: `${prefix}${causeMessage(typeof cause === "object" ? cause : String(cause))}`,
    });

export const disposeWithTimeout = (
  dispose: () => Promise<void>,
  timeoutMs: number = resolveShutdownTimeoutMs(),
): Effect.Effect<void, never> =>
  Effect.tryPromise({
    try: dispose,
    catch: () => undefined,
  }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.ignore);

const SignInResponseSchema = Schema.Struct({
  token: Schema.optional(Schema.String),
  user: Schema.optional(Schema.Struct({ id: Schema.String })),
  message: Schema.optional(Schema.String),
});

const tryAuth = <A>(
  label: string,
  fn: () => Promise<A>,
): Effect.Effect<A, LocalRuntimeError> =>
  Effect.tryPromise({
    try: fn,
    catch: localFailure("LOCAL_AUTH_FAILED", `${label}: `),
  });

const ensurePersonaSetup = (
  app: ReturnType<typeof createApplication>,
  persona: LocalPersona,
  root: string,
  provider: "postgres" | "d1",
  state: WorktreeState["Service"],
): Effect.Effect<
  {
    readonly actor: Actor;
    readonly context: {
      email: string;
      password: string;
      tenantId?: string | undefined;
      workspaceId?: string | undefined;
    };
    readonly save: () => Effect.Effect<void, LocalRuntimeError>;
  },
  LocalRuntimeError | DomainError
> =>
  Effect.gen(function* () {
    const existingOpt = yield* state.readPersonaContext(
      root,
      provider,
      persona,
    );
    const mutableContext: {
      email: string;
      password: string;
      tenantId?: string | undefined;
      workspaceId?: string | undefined;
    } = Option.isSome(existingOpt)
      ? { ...existingOpt.value }
      : {
          email: `${persona}@local.example.test`,
          password: Buffer.from(randomBytes(24)).toString("hex"),
        };

    const save = (): Effect.Effect<void, LocalRuntimeError> =>
      state.writePersonaContext(root, provider, persona, {
        email: mutableContext.email,
        password: mutableContext.password,
        ...(mutableContext.tenantId !== undefined
          ? { tenantId: mutableContext.tenantId }
          : {}),
        ...(mutableContext.workspaceId !== undefined
          ? { workspaceId: mutableContext.workspaceId }
          : {}),
      });

    if (Option.isNone(existingOpt)) {
      yield* save();
    }

    const signInAttempt = yield* tryAuth("signInEmail", () =>
      app.auth.api.signInEmail({
        body: {
          email: mutableContext.email,
          password: mutableContext.password,
        },
      }),
    ).pipe(Effect.result);

    const login =
      signInAttempt._tag === "Success"
        ? signInAttempt.success
        : yield* tryAuth("signUpEmail", () =>
            app.auth.api.signUpEmail({
              body: {
                name: `Local ${persona}`,
                email: mutableContext.email,
                password: mutableContext.password,
              },
            }),
          );

    if (!login.token) {
      return yield* new LocalRuntimeError({
          code: "SESSION_FAILED",
          message: "Local session was not created.",
        });
    }

    const actor: Actor = {
      userId: login.user.id,
      headers: new Headers({ authorization: `Bearer ${login.token}` }),
    };

    if (persona === "owner") {
      const orgs = yield* app.execute("listOrganizations", {}, actor);
      if (
        !mutableContext.tenantId ||
        !orgs.some((o) => o.id === mutableContext.tenantId)
      ) {
        const org = yield* app.execute(
          "createOrganization",
          { name: "Development organization", slug: "development" },
          actor,
        );
        mutableContext.tenantId = org.id;
      }
      const teams = yield* app.execute(
        "listWorkspaces",
        { tenantId: mutableContext.tenantId },
        actor,
      );
      mutableContext.workspaceId = teams.some(
        (t) => t.id === mutableContext.workspaceId,
      )
        ? mutableContext.workspaceId
        : teams[0]?.id;
      if (!mutableContext.workspaceId) {
        const row = yield* app.execute(
          "createWorkspace",
          {
            tenantId: mutableContext.tenantId,
            name: "Development workspace",
          },
          actor,
        );
        mutableContext.workspaceId = row.id;
      }
      // Fixture-only application operation, never an API endpoint or remote command.
      yield* app.seedLocalCredits(mutableContext.tenantId, actor);
    } else {
      const ownerOpt = yield* state.readPersonaContext(root, provider, "owner");
      if (Option.isNone(ownerOpt)) {
        return yield* new LocalRuntimeError({
            code: "OWNER_NOT_SEEDED",
            message: "Owner persona must be seeded before admin or member.",
          });
      }
      const owner = ownerOpt.value;
      const ownerLogin = yield* tryAuth("ownerSignInEmail", () =>
        app.auth.api.signInEmail({
          body: { email: owner.email, password: owner.password },
        }),
      );
      const headers = new Headers({
        authorization: `Bearer ${ownerLogin.token}`,
      });
      mutableContext.tenantId = owner.tenantId;
      mutableContext.workspaceId = owner.workspaceId;
      const members = yield* app.execute(
        "listMembers",
        { tenantId: mutableContext.tenantId },
        { userId: ownerLogin.user.id, headers },
      );
      if (!members.some((m) => m.userId === login.user.id)) {
        yield* tryAuth("addMember", () =>
          app.auth.api.addMember({
            body: {
              organizationId: mutableContext.tenantId ?? "",
              userId: login.user.id,
              role: persona === "admin" ? "admin" : "member",
            },
          }),
        );
      }
      const workspaceId = mutableContext.workspaceId;
      if (workspaceId) {
        const teamAttempt = yield* tryAuth("addTeamMember", () =>
          app.auth.api.addTeamMember({
            headers,
            body: {
              teamId: workspaceId,
              userId: login.user.id,
              organizationId: mutableContext.tenantId,
            },
          }),
        ).pipe(Effect.result);
        if (
          teamAttempt._tag === "Failure" &&
          !teamAttempt.failure.message.includes("already")
        ) {
          return yield* teamAttempt.failure;
        }
      }
    }

    yield* save();
    return { actor, context: mutableContext, save };
  });

export const withLocal = <A, E, R>(
  root: string,
  personaInput: string,
  action: (local: LocalSession) => Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E | LocalRuntimeFailure | RemoteTransportError | DomainError,
  | R
  | WorktreeState
  | LocalInfra
  | LocalSeed
  | ProcessSupervisor
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const state = yield* WorktreeState;
    const infra = yield* LocalInfra;
    const seed = yield* LocalSeed;
    const processes = yield* ProcessSupervisor;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const http = yield* HttpClient.HttpClient;

    yield* state.assertWorktreeAvailable(root);
    if (!isLocalPersona(personaInput)) {
      return yield* new LocalRuntimeError({
          code: "INVALID_PERSONA",
          message: "Expected owner, admin or member persona.",
        });
    }
    const persona: LocalPersona = personaInput;
    const database = yield* state.readDatabaseSelection(root);

    // Attach to an already-running pnpm dev runtime when active.
    const activeOpt = yield* state.readActiveRuntime(root);
    if (Option.isSome(activeOpt)) {
      const active = activeOpt.value;
      const identityOpt = yield* state.readWorktreeContext(root);
      if (Option.isNone(identityOpt)) {
        return yield* new LocalRuntimeError({
            code: "MISSING_WORKTREE_IDENTITY",
            message:
              "Missing worktree identity; restart setup before attaching the CLI",
          });
      }
      yield* Effect.tryPromise({
        try: () => assertLocalEndpoint(active.api, identityOpt.value.id),
        catch: localFailure("LOCAL_ENDPOINT_MISMATCH"),
      });

      const contextOpt = yield* state.readPersonaContext(
        root,
        database.provider,
        persona,
      );
      if (Option.isNone(contextOpt)) {
        return yield* new LocalRuntimeError({
            code: "PERSONA_NOT_SEEDED",
            message: `Local ${persona} persona has not been seeded yet. Run pnpm cli dev seed.`,
          });
      }
      const mutableContext: {
        email: string;
        password: string;
        tenantId?: string | undefined;
        workspaceId?: string | undefined;
      } = { ...contextOpt.value };

      const signInRes = yield* http
        .execute(
          HttpClientRequest.bodyJsonUnsafe(
            HttpClientRequest.post(`${active.api}/api/auth/sign-in/email`).pipe(
              HttpClientRequest.setHeader("origin", active.web),
            ),
            {
              email: mutableContext.email,
              password: mutableContext.password,
            },
          ),
        )
        .pipe(
          Effect.mapError(
            (error) =>
              new LocalRuntimeError({
                code: "ATTACH_LOGIN_FAILED",
                message: `Unable to reach local auth endpoint: ${error.message}`,
              }),
          ),
        );
      const signInText = yield* signInRes.text.pipe(
        Effect.mapError(
          (error) =>
            new LocalRuntimeError({
              code: "ATTACH_LOGIN_FAILED",
              message: `Unable to read login response: ${error.message}`,
            }),
        ),
      );
      const login = yield* Schema.decodeEffect(
        Schema.fromJsonString(SignInResponseSchema),
      )(signInText).pipe(
        Effect.mapError(
          (error) =>
            new LocalRuntimeError({
              code: "ATTACH_LOGIN_FAILED",
              message: `Invalid login response: ${error.message}`,
            }),
        ),
      );

      if (
        signInRes.status < 200 ||
        signInRes.status >= 300 ||
        !login.token ||
        !login.user
      ) {
        return yield* new LocalRuntimeError({
            code: "ATTACH_LOGIN_FAILED",
            message:
              login.message ?? "Unable to attach to the worktree runtime.",
          });
      }
      const token = login.token;
      const actor: Actor = {
        userId: login.user.id,
        headers: new Headers({ authorization: `Bearer ${token}` }),
      };

      // A lookup by id cannot carry Id through to the decoded output, so the overload states
      // the per-operation result type the implementation decodes with that operation's schema.
      function execute<Id extends OperationId>(id: Id, input: LocalOperationInput): Effect.Effect<OperationById[Id]["output"]["Type"], DomainError>;
      function execute(id: string, input: LocalOperationInput): Effect.Effect<OperationResult<string>, DomainError> {
        return Effect.gen(function* () {
          const op: Operation | undefined = operations.find(
            (entry) => entry.id === id,
          );
          if (!op) {
            return yield* failure("not_found", "Unknown operation");
          }
          const validated = yield* Schema.decodeUnknownEffect(op.input)(input).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(JsonInputRecordSchema)),
            Effect.mapError(() => failure("invalid", "Invalid command input")),
          );
          const result = yield* executeInternalRemoteOperation(
            active.api,
            token,
            op,
            validated,
          ).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.mapError((error) =>
              failure("unavailable", error.message),
            ),
          );
          return yield* Schema.decodeUnknownEffect(op.output)(result).pipe(
            Effect.mapError(() =>
              failure("unavailable", "Invalid API result"),
            ),
          );
        });
      }

      const save = (): Effect.Effect<void, LocalRuntimeError> =>
        state.writePersonaContext(root, database.provider, persona, {
          email: mutableContext.email,
          password: mutableContext.password,
          ...(mutableContext.tenantId !== undefined
            ? { tenantId: mutableContext.tenantId }
            : {}),
          ...(mutableContext.workspaceId !== undefined
            ? { workspaceId: mutableContext.workspaceId }
            : {}),
        });

      return yield* action({
        app: { execute },
        env: undefined,
        actor,
        context: mutableContext,
        save,
      });
    }

    // Direct local execution inside a bounded Effect Scope.
    const providerDir = localStateDir(root, database.provider);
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

    return yield* Effect.scoped(
      Effect.gen(function* () {
        yield* processes.acquireDirectoryLock(path.join(root, "state"), {
          staleMs: 10_000,
          timeoutMs: 60_000,
          retryDelayMs: 250,
          unlockOnProcessExit: true,
        });
        yield* state.assertWorktreeAvailable(root);
        yield* seed.ensureDevVars(root);
        const storage = yield* infra.localStorageEnvironment(root);
        const urls = yield* infra.configureLocalPostgresEnv(root);

        yield* processes.runCommand("pnpm", ["db:migrate:local"], {
          cwd: root,
          stderrOnly: true,
        });

        let platformRef:
          | Awaited<ReturnType<typeof getPlatformProxy<PlatformEnv>>>
          | undefined;
        let databaseRef: ReturnType<typeof openDatabaseEnv> | undefined;

        const disposeBoth = Effect.gen(function* () {
          const timeoutMs = resolveShutdownTimeoutMs();
          const currentDb = databaseRef;
          databaseRef = undefined;
          if (currentDb) {
            yield* disposeWithTimeout(() => currentDb.dispose(), timeoutMs);
          }
          const currentPlatform = platformRef;
          platformRef = undefined;
          if (currentPlatform) {
            yield* disposeWithTimeout(
              () => currentPlatform.dispose(),
              timeoutMs,
            );
          }
        });

        const platform = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              getPlatformProxy<PlatformEnv>({
                configPath: path.join(root, "apps/api/wrangler.jsonc"),
                persist: { path: path.join(providerDir, "v3") },
                remoteBindings: false,
              }),
            catch: localFailure("PLATFORM_PROXY_FAILED", "Failed to open Wrangler platform proxy: "),
          }).pipe(
            Effect.tap((proxy) =>
              Effect.sync(() => {
                platformRef = proxy;
              }),
            ),
          ),
          () => disposeBoth,
        );

        const databaseRuntime = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const opened = openDatabaseEnv({
              ...localDatabaseEnv(platform.env, { ...urls }),
              ...storage,
            });
            databaseRef = opened;
            return opened;
          }),
          () => disposeBoth,
        );

        const {
          LOCAL_EXTERNAL_EFFECTS: _localExternalEffects,
          RESEND_API_KEY: _resendApiKey,
          STRIPE_SECRET_KEY: _stripeSecretKey,
          ...baseEnv
        } = databaseRuntime.env;
        const nativeBridgeSecret =
          process.env.NATIVE_BRIDGE_SECRET ??
          databaseRuntime.env.NATIVE_BRIDGE_SECRET;
        const env: EdgeEnv = {
          ...baseEnv,
          ENVIRONMENT: "local" as const,
          ...(nativeBridgeSecret !== undefined
            ? { NATIVE_BRIDGE_SECRET: nativeBridgeSecret }
            : {}),
          ENABLED_MODULES: process.env.LOCAL_MODULES ?? "",
          SYSTEM_ADMIN_EMAILS: process.env.LOCAL_SYSTEM_ADMIN_EMAILS ?? "",
        };
        const app = createApplication(env);

        const setup = yield* ensurePersonaSetup(
          app,
          persona,
          root,
          database.provider,
          state,
        );

        return yield* action({
          app,
          env,
          actor: setup.actor,
          context: setup.context,
          save: setup.save,
          disposeRuntime: () => disposeBoth,
        });
      }),
    );
  });

export const seedLocalPersonas = (
  root: string,
  personas: readonly LocalPersona[] = LOCAL_PERSONAS,
): Effect.Effect<
  readonly SeedPersonaOutcome[],
  LocalRuntimeFailure | RemoteTransportError | DomainError,
  | WorktreeState
  | LocalInfra
  | LocalSeed
  | ProcessSupervisor
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const seed = yield* LocalSeed;
    const ordered: LocalPersona[] = personas.includes("owner")
      ? [...personas]
      : ["owner", ...personas];
    const results = yield* seed.runSeedPersonas(root, ordered, (persona) =>
      withLocal(root, persona, (local) =>
        Effect.succeed<SeedPersonaOutcome>({
          persona,
          email: local.context.email,
          organization: local.context.tenantId ?? null,
          workspace: local.context.workspaceId ?? null,
        }),
      ),
    );
    return results.filter((entry) => personas.includes(entry.persona));
  });

export const resetLocal = (
  root: string,
  confirmed: boolean,
): Effect.Effect<ResetLocalOutcome, LocalRuntimeFailure, LocalSeed> =>
  Effect.gen(function* () {
    const seed = yield* LocalSeed;
    return yield* seed.resetLocalState(root, confirmed);
  });
