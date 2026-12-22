/**
 * Provider credentials on the control-plane SQLite database: the agent CLIs and API endpoints a
 * studio worker runs stages with, their encrypted BYOK keys and the OAuth sign-in flows a worker
 * drives. The caller hands in the cipher; plaintext keys reach only `resolveForWorker`, and no
 * view, log line or error carries a key or its ciphertext.
 */
import { and, asc, desc, eq, inArray, lt, ne, notExists } from "drizzle-orm";
import { Data, Effect, Option, Schema } from "effect";
import { type OptionDescriptor, OptionDescriptorSchema, type ProviderModel, ProviderModelSchema } from "@tx-agent-kit/provider-core/model";
import { currentProtocol, PROVIDER_CATALOG } from "@tx-agent-kit/provider-registry/catalog";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { providerCredentials, providerOAuthFlows } from "./schema";

type ProviderCredentialRow = typeof providerCredentials.$inferSelect;
type ProviderOAuthFlowRow = typeof providerOAuthFlows.$inferSelect;

export type ProviderAuthMode = ProviderCredentialRow["auth_mode"];
export type ProviderOAuthStatus = ProviderCredentialRow["oauth_status"];
export type OAuthFlowStatus = ProviderOAuthFlowRow["status"];

/** Encrypts BYOK keys at rest. The control plane's AES-256-GCM cipher satisfies it. */
export interface ProviderSecretsCipher {
  readonly encrypt: (plaintext: string) => string;
  readonly decrypt: (ciphertext: string) => string | null;
  readonly maskKey: (plaintext: string) => string;
}

export class ProviderCredentialsError extends Data.TaggedError("ProviderCredentialsError")<{
  readonly code: "bad_request" | "not_found" | "conflict" | "db_error";
  readonly message: string;
}> {}

export interface PublicOAuthFlowView {
  readonly flowId: string;
  readonly providerId: string;
  readonly status: OAuthFlowStatus;
  readonly authMethod: string;
  readonly signInUrl: string | null;
  readonly userCode: string | null;
  readonly hasSubmittedCode: boolean;
  readonly workerId: string | null;
  readonly detailMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The models an instance offers, each with its own settings. */
const ReportedModels = Schema.Struct({
  models: Schema.Array(ProviderModelSchema),
  /** What a model that is not listed, or does not name its settings, takes. */
  fallbackOptions: Schema.Array(OptionDescriptorSchema),
});
const decodeReportedModels = Schema.decodeUnknownOption(Schema.fromJsonString(ReportedModels));

export interface PublicProviderModels {
  readonly models: ReadonlyArray<ProviderModel>;
  readonly fallbackOptions: ReadonlyArray<OptionDescriptor>;
  readonly reportedAt: string;
  readonly workerId: string | null;
}

export interface PublicProviderView {
  readonly providerId: string;
  readonly displayName: string;
  readonly protocol: string;
  readonly enabled: boolean;
  readonly authMode: ProviderAuthMode;
  readonly hasApiKey: boolean;
  readonly keyHint: string | null;
  readonly binaryPath: string | null;
  readonly homePath: string | null;
  readonly baseUrl: string | null;
  readonly defaultModel: string | null;
  readonly isBuiltin: boolean;
  readonly oauthStatus: ProviderOAuthStatus;
  readonly oauthAccount: string | null;
  readonly updatedAt: string;
  readonly activeOAuthFlow: PublicOAuthFlowView | null;
  /** As last reported by a worker that has the agent; null until one has. */
  readonly offered: PublicProviderModels | null;
}

export interface CreateProviderInput {
  readonly providerId: string;
  readonly displayName: string;
  readonly protocol: string;
  readonly authMode?: ProviderAuthMode;
  readonly apiKey?: string;
  readonly binaryPath?: string;
  readonly homePath?: string;
  readonly baseUrl?: string;
  readonly defaultModel?: string;
}

/** An absent field keeps its value; null clears a nullable one. */
export interface UpdateProviderInput {
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly authMode?: ProviderAuthMode;
  readonly apiKey?: string;
  readonly binaryPath?: string | null;
  readonly homePath?: string | null;
  readonly baseUrl?: string | null;
  readonly defaultModel?: string | null;
}

export interface WorkerCredentials {
  readonly providerId: string;
  /** Which agent it is an instance of; absent for a provider nobody added. */
  readonly protocol?: string;
  readonly authMode: ProviderAuthMode;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly defaultModel?: string;
  readonly homePath?: string;
  readonly binaryPath?: string;
}

export interface WorkerOAuthPoll {
  readonly pendingFlows: ReadonlyArray<{
    readonly flowId: string;
    readonly providerId: string;
    readonly protocol: string;
    readonly authMethod: string;
    readonly binaryPath: string | null;
    readonly homePath: string | null;
  }>;
  readonly submittedCodes: ReadonlyArray<{ readonly flowId: string; readonly code: string }>;
  readonly cancelledFlowIds: ReadonlyArray<string>;
  /** Every enabled provider, for the worker to say which models it finds for it. `revision` changes with its settings. */
  readonly instances: ReadonlyArray<{ readonly providerId: string; readonly protocol: string; readonly revision: string }>;
}

export interface WorkerOAuthReport {
  readonly flowId?: string;
  readonly status?: OAuthFlowStatus;
  readonly signInUrl?: string | null;
  readonly userCode?: string | null;
  readonly detailMessage?: string | null;
  readonly providerStatuses?: ReadonlyArray<{
    readonly providerId: string;
    readonly oauthStatus: ProviderOAuthStatus;
    readonly oauthAccount?: string | null;
  }>;
  readonly workerId?: string;
  readonly providerModels?: ReadonlyArray<{
    readonly providerId: string;
    readonly models: ReadonlyArray<ProviderModel>;
    readonly fallbackOptions: ReadonlyArray<OptionDescriptor>;
  }>;
}

const DEFAULT_PROVIDERS = PROVIDER_CATALOG.map((provider) => ({
  provider_id: provider.id,
  display_name: provider.displayName,
  protocol: provider.protocol,
  default_model: provider.defaultModel,
}));

const OAUTH_FLOW_STALE_MS = 10 * 60_000;
const ACTIVE_FLOW_STATUSES: ReadonlyArray<OAuthFlowStatus> = ["pending", "awaiting_url", "awaiting_code"];
const ENDED_FLOW_STATUSES: ReadonlySet<OAuthFlowStatus> = new Set<OAuthFlowStatus>([
  "authenticated",
  "failed",
  "cancelled",
]);
const WORKER_POLL_BATCH = 4;

const toFlowView = (row: ProviderOAuthFlowRow): PublicOAuthFlowView => ({
  flowId: row.flow_id,
  providerId: row.provider_id,
  status: row.status,
  authMethod: row.auth_method,
  signInUrl: row.sign_in_url,
  userCode: row.user_code,
  hasSubmittedCode: Boolean(row.submitted_code),
  workerId: row.worker_id,
  detailMessage: row.detail_message,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toModels = (row: ProviderCredentialRow): PublicProviderModels | null => {
  const reported = Option.getOrUndefined(decodeReportedModels(row.models_json));
  return reported && row.models_reported_at ? { ...reported, reportedAt: row.models_reported_at, workerId: row.models_worker_id } : null;
};

const toPublicView = (
  row: ProviderCredentialRow,
  activeFlow: ProviderOAuthFlowRow | undefined,
): PublicProviderView => ({
  providerId: row.provider_id,
  displayName: row.display_name,
  protocol: row.protocol,
  enabled: row.enabled,
  authMode: row.auth_mode,
  hasApiKey: Boolean(row.encrypted_api_key),
  keyHint: row.key_hint,
  binaryPath: row.binary_path,
  homePath: row.home_path,
  baseUrl: row.base_url,
  defaultModel: row.default_model,
  isBuiltin: row.is_builtin,
  oauthStatus: row.oauth_status,
  oauthAccount: row.oauth_account,
  updatedAt: row.updated_at,
  activeOAuthFlow: activeFlow ? toFlowView(activeFlow) : null,
  offered: toModels(row),
});

/** A trimmed optional text field: absent keeps `current`, blank or null clears it. */
const nextText = (input: string | null | undefined, current: string | null): string | null =>
  input === undefined ? current : input?.trim() || null;

const IMMEDIATE = { behavior: "immediate" } as const;

/**
 * Run a synchronous Drizzle body, usually one BEGIN IMMEDIATE transaction. A failure reports the
 * SQLite error behind Drizzle's query error, never the statement's parameters.
 */
const attempt = <A>(body: () => A): Effect.Effect<A, ProviderCredentialsError> =>
  Effect.try({
    try: body,
    catch: (err) => new ProviderCredentialsError(describeSqliteFailure("tx", err instanceof Error ? err : String(err))),
  });

const selectProvider = (tx: ControlPlaneSqlite, providerId: string): ProviderCredentialRow | undefined =>
  tx.select().from(providerCredentials).where(eq(providerCredentials.provider_id, providerId)).get();

const selectFlow = (tx: ControlPlaneSqlite, flowId: string): ProviderOAuthFlowRow | undefined =>
  tx.select().from(providerOAuthFlows).where(eq(providerOAuthFlows.flow_id, flowId)).get();

const activeFlowFor = (tx: ControlPlaneSqlite, providerId: string): ProviderOAuthFlowRow | undefined =>
  tx
    .select()
    .from(providerOAuthFlows)
    .where(
      and(eq(providerOAuthFlows.provider_id, providerId), inArray(providerOAuthFlows.status, ACTIVE_FLOW_STATUSES)),
    )
    .orderBy(desc(providerOAuthFlows.created_at))
    .limit(1)
    .get();

/** The view of a provider row the transaction just wrote, with its active sign-in flow. */
const providerView = (tx: ControlPlaneSqlite, providerId: string): PublicProviderView | null => {
  const row = selectProvider(tx, providerId);
  return row ? toPublicView(row, activeFlowFor(tx, providerId)) : null;
};

const flowView = (tx: ControlPlaneSqlite, flowId: string): PublicOAuthFlowView | null => {
  const row = selectFlow(tx, flowId);
  return row ? toFlowView(row) : null;
};

/**
 * The login CLI gives up after 5 minutes, so a flow untouched for 10 has ended even when its
 * worker restarted (or none picked it up) and never reported. Fail it and stop showing the
 * provider as 'pending'; the worker's next status probe sets the real sign-in state.
 */
const expireStaleOAuthFlows = (tx: ControlPlaneSqlite): void => {
  const now = new Date();
  const ts = now.toISOString();
  const cutoff = new Date(now.getTime() - OAUTH_FLOW_STALE_MS).toISOString();
  const stale = tx
    .select({ flow_id: providerOAuthFlows.flow_id, provider_id: providerOAuthFlows.provider_id })
    .from(providerOAuthFlows)
    .where(and(inArray(providerOAuthFlows.status, ACTIVE_FLOW_STATUSES), lt(providerOAuthFlows.updated_at, cutoff)))
    .all();
  for (const flow of stale) {
    tx.update(providerOAuthFlows)
      .set({
        status: "failed",
        submitted_code: null,
        detail_message: "Sign-in expired before it finished. Start sign-in again.",
        updated_at: ts,
      })
      .where(eq(providerOAuthFlows.flow_id, flow.flow_id))
      .run();
    tx.update(providerCredentials)
      .set({ oauth_status: "unknown", updated_at: ts })
      .where(
        and(
          eq(providerCredentials.provider_id, flow.provider_id),
          eq(providerCredentials.oauth_status, "pending"),
          notExists(
            tx
              .select({ flow_id: providerOAuthFlows.flow_id })
              .from(providerOAuthFlows)
              .where(
                and(
                  eq(providerOAuthFlows.provider_id, flow.provider_id),
                  inArray(providerOAuthFlows.status, ACTIVE_FLOW_STATUSES),
                ),
              ),
          ),
        ),
      )
      .run();
  }
};

/** Apply a worker's report on one flow. A flow that has ended keeps its final state. */
const applyFlowReport = (tx: ControlPlaneSqlite, flowId: string, input: WorkerOAuthReport, ts: string): void => {
  const existing = selectFlow(tx, flowId);
  // The login CLI killed by a cancel or timeout reports "failed" after the fact.
  if (!existing || ENDED_FLOW_STATUSES.has(existing.status)) return;
  const status = input.status ?? existing.status;
  tx.update(providerOAuthFlows)
    .set({
      status,
      sign_in_url: input.signInUrl !== undefined ? input.signInUrl : existing.sign_in_url,
      user_code: input.userCode !== undefined ? input.userCode : existing.user_code,
      detail_message: input.detailMessage !== undefined ? input.detailMessage : existing.detail_message,
      updated_at: ts,
    })
    .where(eq(providerOAuthFlows.flow_id, flowId))
    .run();
  const forProvider = eq(providerCredentials.provider_id, existing.provider_id);
  if (status === "authenticated") {
    tx.update(providerCredentials)
      .set({ oauth_status: "authenticated", auth_mode: "oauth", updated_at: ts })
      .where(forProvider)
      .run();
  } else if (status === "failed") {
    tx.update(providerCredentials).set({ oauth_status: "unauthenticated", updated_at: ts }).where(forProvider).run();
  }
};

/** The agents domain's provider-credentials service on the control-plane database. */
export const makeProviderCredentials = (db: ControlPlaneSqlite, cipher: ProviderSecretsCipher) => {
  /** Seed the built-in providers; an existing row keeps every value an operator set. */
  const ensureDefaults = (): Effect.Effect<void, ProviderCredentialsError> =>
    attempt(() =>
      db.transaction((tx) => {
        const ts = new Date().toISOString();
        tx.insert(providerCredentials)
          .values(
            DEFAULT_PROVIDERS.map((p) => ({
              ...p,
              enabled: true,
              auth_mode: "oauth" as const,
              is_builtin: true,
              oauth_status: "unknown" as const,
              updated_at: ts,
            })),
          )
          .onConflictDoNothing()
          .run();
      }, IMMEDIATE),
    );

  return {
    ensureDefaults,

    /**
     * Fail the sign-in flows nobody finished (see expireStaleOAuthFlows). The maintenance sweep
     * calls it; reads never do, so a GET writes nothing (INV-DISPATCH-023).
     */
    expireStaleOAuthFlows: (): Effect.Effect<void, ProviderCredentialsError> =>
      attempt(() => db.transaction(expireStaleOAuthFlows, IMMEDIATE)),

    /** Every provider. Seeding a missing built-in is the one write, and only on a database not yet booted. */
    listProviders: (): Effect.Effect<ReadonlyArray<PublicProviderView>, ProviderCredentialsError> =>
      ensureDefaults().pipe(
        Effect.andThen(
          attempt(() =>
            db.transaction((tx) =>
              tx
                .select()
                .from(providerCredentials)
                .orderBy(desc(providerCredentials.is_builtin), asc(providerCredentials.display_name))
                .all()
                .map((row) => toPublicView(row, activeFlowFor(tx, row.provider_id))),
            ),
          ),
        ),
      ),

    createProvider: (input: CreateProviderInput): Effect.Effect<PublicProviderView, ProviderCredentialsError> =>
      Effect.gen(function* () {
        yield* ensureDefaults();
        const cleanKey = input.apiKey?.trim();
        const encrypted = cleanKey ? cipher.encrypt(cleanKey) : null;
        const row = yield* attempt(() =>
          db.transaction(
            (tx) =>
              tx
                .insert(providerCredentials)
                .values({
                  provider_id: input.providerId,
                  display_name: input.displayName,
                  protocol: currentProtocol(input.protocol),
                  enabled: true,
                  auth_mode: input.authMode ?? (encrypted ? "api_key" : "oauth"),
                  encrypted_api_key: encrypted,
                  key_hint: cleanKey ? cipher.maskKey(cleanKey) : null,
                  binary_path: input.binaryPath?.trim() || null,
                  home_path: input.homePath?.trim() || null,
                  base_url: input.baseUrl?.trim() || null,
                  default_model: input.defaultModel?.trim() || null,
                  is_builtin: false,
                  oauth_status: "unknown",
                  updated_at: new Date().toISOString(),
                })
                .returning()
                .get(),
            IMMEDIATE,
          ),
        );
        return toPublicView(row, undefined);
      }),

    updateProvider: (
      providerId: string,
      input: UpdateProviderInput,
    ): Effect.Effect<PublicProviderView | null, ProviderCredentialsError> =>
      Effect.gen(function* () {
        yield* ensureDefaults();
        const result = yield* attempt(() =>
          db.transaction((tx) => {
            const existing = selectProvider(tx, providerId);
            if (!existing) return null;
            const cleanKey = input.apiKey?.trim();
            const baseUrl = nextText(input.baseUrl, existing.base_url);
            // A stored key is sent to whatever base URL is set, so it may only follow a new
            // address when the caller re-enters it. Clearing the base URL is always safe.
            if (baseUrl !== null && baseUrl !== existing.base_url && existing.encrypted_api_key && !cleanKey) {
              return "key_required" as const;
            }
            tx.update(providerCredentials)
              .set({
                display_name: input.displayName?.trim() || existing.display_name,
                enabled: input.enabled ?? existing.enabled,
                auth_mode: input.authMode ?? existing.auth_mode,
                encrypted_api_key: cleanKey ? cipher.encrypt(cleanKey) : existing.encrypted_api_key,
                key_hint: cleanKey ? cipher.maskKey(cleanKey) : existing.key_hint,
                binary_path: nextText(input.binaryPath, existing.binary_path),
                home_path: nextText(input.homePath, existing.home_path),
                base_url: baseUrl,
                default_model: nextText(input.defaultModel, existing.default_model),
                updated_at: new Date().toISOString(),
              })
              .where(eq(providerCredentials.provider_id, providerId))
              .run();
            return providerView(tx, providerId);
          }, IMMEDIATE),
        );
        if (result === "key_required") {
          return yield* new ProviderCredentialsError({
            code: "bad_request",
            message: "Enter the API key again to change the base URL. A saved key is never sent to a new address.",
          });
        }
        return result;
      }),

    clearApiKey: (providerId: string): Effect.Effect<PublicProviderView | null, ProviderCredentialsError> =>
      attempt(() =>
        db.transaction((tx) => {
          if (!selectProvider(tx, providerId)) return null;
          tx.update(providerCredentials)
            .set({ encrypted_api_key: null, key_hint: null, auth_mode: "oauth", updated_at: new Date().toISOString() })
            .where(eq(providerCredentials.provider_id, providerId))
            .run();
          return providerView(tx, providerId);
        }, IMMEDIATE),
      ),

    /** Delete a custom provider; false when none matched (built-in providers are never deleted). */
    deleteCustomProvider: (providerId: string): Effect.Effect<boolean, ProviderCredentialsError> =>
      attempt(() =>
        db.transaction(
          (tx) =>
            Number(
              tx
                .delete(providerCredentials)
                .where(and(eq(providerCredentials.provider_id, providerId), eq(providerCredentials.is_builtin, false)))
                .run().changes,
            ) > 0,
          IMMEDIATE,
        ),
      ),

    /** Worker-only decryption: the plaintext key is returned only in api_key mode. */
    resolveForWorker: (providerId: string): Effect.Effect<WorkerCredentials, ProviderCredentialsError> =>
      ensureDefaults().pipe(
        Effect.andThen(
          attempt(() =>
            db.transaction((tx): WorkerCredentials => {
              const row = selectProvider(tx, providerId);
              if (!row) return { providerId, authMode: "oauth" };
              const decrypted =
                row.auth_mode === "api_key" && row.encrypted_api_key ? cipher.decrypt(row.encrypted_api_key) : null;
              return {
                providerId: row.provider_id,
                protocol: row.protocol,
                authMode: decrypted ? "api_key" : "oauth",
                ...(decrypted ? { apiKey: decrypted } : {}),
                ...(row.base_url ? { baseUrl: row.base_url } : {}),
                ...(row.default_model ? { defaultModel: row.default_model } : {}),
                ...(row.home_path ? { homePath: row.home_path } : {}),
                ...(row.binary_path ? { binaryPath: row.binary_path } : {}),
              };
            }, IMMEDIATE),
          ),
        ),
      ),

    /** Start a sign-in flow, cancelling any the provider already has in progress. */
    startOAuthFlow: (
      providerId: string,
      authMethod: string,
    ): Effect.Effect<PublicOAuthFlowView, ProviderCredentialsError> =>
      Effect.gen(function* () {
        yield* ensureDefaults();
        const ts = new Date().toISOString();
        const flowId = `oauth_${crypto.randomUUID().slice(0, 10)}`;
        const flow = yield* attempt(() =>
          db.transaction((tx) => {
            // The worker only picks up flows for a known provider; refuse the rest up front.
            if (!selectProvider(tx, providerId)) return null;
            tx.update(providerOAuthFlows)
              .set({ status: "cancelled", updated_at: ts })
              .where(
                and(
                  eq(providerOAuthFlows.provider_id, providerId),
                  inArray(providerOAuthFlows.status, ACTIVE_FLOW_STATUSES),
                ),
              )
              .run();
            const row = tx
              .insert(providerOAuthFlows)
              .values({
                flow_id: flowId,
                provider_id: providerId,
                status: "pending",
                auth_method: authMethod,
                detail_message: "Waiting for worker to start OAuth sign-in flow...",
                created_at: ts,
                updated_at: ts,
              })
              .returning()
              .get();
            tx.update(providerCredentials)
              .set({ oauth_status: "pending", updated_at: ts })
              .where(eq(providerCredentials.provider_id, providerId))
              .run();
            return toFlowView(row);
          }, IMMEDIATE),
        );
        if (!flow) {
          return yield* new ProviderCredentialsError({
            code: "not_found",
            message: `Provider "${providerId}" not found`,
          });
        }
        return flow;
      }),

    getOAuthFlow: (flowId: string): Effect.Effect<PublicOAuthFlowView | null, ProviderCredentialsError> =>
      attempt(() => flowView(db, flowId)),

    submitOAuthCode: (
      flowId: string,
      code: string,
    ): Effect.Effect<PublicOAuthFlowView | null, ProviderCredentialsError> =>
      attempt(() =>
        db.transaction((tx) => {
          if (!selectFlow(tx, flowId)) return null;
          tx.update(providerOAuthFlows)
            .set({
              submitted_code: code.trim(),
              detail_message: "Code submitted, verifying with CLI...",
              updated_at: new Date().toISOString(),
            })
            .where(eq(providerOAuthFlows.flow_id, flowId))
            .run();
          return flowView(tx, flowId);
        }, IMMEDIATE),
      ),

    /** Cancel a flow. One that has already ended keeps its final state. */
    cancelOAuthFlow: (flowId: string): Effect.Effect<PublicOAuthFlowView | null, ProviderCredentialsError> =>
      attempt(() =>
        db.transaction((tx) => {
          const existing = selectFlow(tx, flowId);
          if (!existing) return null;
          if (ENDED_FLOW_STATUSES.has(existing.status)) return toFlowView(existing);
          tx.update(providerOAuthFlows)
            .set({
              status: "cancelled",
              submitted_code: null,
              detail_message: "Cancelled by operator.",
              updated_at: new Date().toISOString(),
            })
            .where(eq(providerOAuthFlows.flow_id, flowId))
            .run();
          return flowView(tx, flowId);
        }, IMMEDIATE),
      ),

    /**
     * Claim up to four pending flows for a worker, hand it the codes operators submitted for its
     * flows (each code is handed over once), and list its flows an operator cancelled.
     */
    pollOAuthFlowsForWorker: (workerId: string): Effect.Effect<WorkerOAuthPoll, ProviderCredentialsError> =>
      attempt(() =>
        db.transaction((tx): WorkerOAuthPoll => {
          expireStaleOAuthFlows(tx);
          const ts = new Date().toISOString();
          const pending = tx
            .select({
              flowId: providerOAuthFlows.flow_id,
              providerId: providerOAuthFlows.provider_id,
              protocol: providerCredentials.protocol,
              authMethod: providerOAuthFlows.auth_method,
              binaryPath: providerCredentials.binary_path,
              homePath: providerCredentials.home_path,
            })
            .from(providerOAuthFlows)
            .innerJoin(providerCredentials, eq(providerCredentials.provider_id, providerOAuthFlows.provider_id))
            .where(eq(providerOAuthFlows.status, "pending"))
            .orderBy(asc(providerOAuthFlows.created_at))
            .limit(WORKER_POLL_BATCH)
            .all();
          for (const flow of pending) {
            tx.update(providerOAuthFlows)
              .set({
                status: "awaiting_url",
                worker_id: workerId,
                detail_message: "Starting provider CLI sign-in...",
                updated_at: ts,
              })
              .where(eq(providerOAuthFlows.flow_id, flow.flowId))
              .run();
          }

          const submittedCodes = tx
            .select({ flowId: providerOAuthFlows.flow_id, code: providerOAuthFlows.submitted_code })
            .from(providerOAuthFlows)
            .where(
              and(
                eq(providerOAuthFlows.worker_id, workerId),
                inArray(providerOAuthFlows.status, ["awaiting_url", "awaiting_code"]),
              ),
            )
            .all()
            .flatMap(({ flowId, code }) => (code === null ? [] : [{ flowId, code }]));
          for (const { flowId } of submittedCodes) {
            tx.update(providerOAuthFlows)
              .set({ submitted_code: null, updated_at: ts })
              .where(eq(providerOAuthFlows.flow_id, flowId))
              .run();
          }

          const cancelledFlowIds = tx
            .select({ flowId: providerOAuthFlows.flow_id })
            .from(providerOAuthFlows)
            .where(and(eq(providerOAuthFlows.worker_id, workerId), eq(providerOAuthFlows.status, "cancelled")))
            .all()
            .map(({ flowId }) => flowId);

          const instances = tx
            .select({ providerId: providerCredentials.provider_id, protocol: providerCredentials.protocol, revision: providerCredentials.updated_at })
            .from(providerCredentials)
            .where(eq(providerCredentials.enabled, true))
            .orderBy(asc(providerCredentials.provider_id))
            .all();

          return { pendingFlows: pending, submittedCodes, cancelledFlowIds, instances };
        }, IMMEDIATE),
      ),

    /** Record a worker's progress on a flow, and the sign-in state and the models it found for each provider. */
    updateOAuthFlowFromWorker: (input: WorkerOAuthReport): Effect.Effect<void, ProviderCredentialsError> =>
      attempt(() =>
        db.transaction((tx) => {
          const ts = new Date().toISOString();
          if (input.flowId) applyFlowReport(tx, input.flowId, input, ts);
          for (const st of input.providerStatuses ?? []) {
            // "unknown" means the probe could not check (agy has no status command), so it never
            // undoes a completed sign-in. A missing account keeps the one on record.
            tx.update(providerCredentials)
              .set({
                oauth_status: st.oauthStatus,
                ...(typeof st.oauthAccount === "string" ? { oauth_account: st.oauthAccount } : {}),
                updated_at: ts,
              })
              .where(
                and(
                  eq(providerCredentials.provider_id, st.providerId),
                  st.oauthStatus === "unknown" ? ne(providerCredentials.oauth_status, "authenticated") : undefined,
                ),
              )
              .run();
          }
          for (const { providerId, models, fallbackOptions } of input.providerModels ?? []) {
            // Not a change of its settings, so updated_at stays: it is the revision that workers go by.
            tx.update(providerCredentials)
              .set({ models_json: JSON.stringify({ models, fallbackOptions }), models_reported_at: ts, models_worker_id: input.workerId ?? null })
              .where(eq(providerCredentials.provider_id, providerId))
              .run();
          }
        }, IMMEDIATE),
      ),
  };
};

export type ProviderCredentials = ReturnType<typeof makeProviderCredentials>;
