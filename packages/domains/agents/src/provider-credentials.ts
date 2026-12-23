/**
 * Provider credentials on the control-plane SQLite database: the agent CLIs and API endpoints a
 * worker runs stages with, their encrypted BYOK keys and the OAuth sign-in flows a worker
 * drives. The caller hands in the cipher; plaintext keys reach only `resolveForWorker`, and no
 * view, log line or error carries a key or its ciphertext.
 */
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { type Effect, Option, Schema } from "effect";
import { currentProtocol, infoForProtocol, PROVIDER_CATALOG } from "@factorify/provider-registry/catalog";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, inTransaction, newId, refuse, type SecretsCipher } from "@factorify/runtime";
import {
  type CreateProviderInput,
  type OAuthFlowStatus,
  type PublicOAuthFlowView,
  type PublicProviderView,
  ReportedModelsSchema,
  type UpdateProviderInput,
  type WorkerCredentials,
  type WorkerOAuthPoll,
  type WorkerOAuthReport,
} from "./provider-schemas";
import { providerCredentials, providerOAuthFlows } from "./schema";

type ProviderCredentialRow = typeof providerCredentials.$inferSelect;
type ProviderOAuthFlowRow = typeof providerOAuthFlows.$inferSelect;

const decodeReportedModels = Schema.decodeUnknownOption(Schema.fromJsonString(ReportedModelsSchema));

const DEFAULT_PROVIDERS = PROVIDER_CATALOG.map((provider) => ({
  provider_id: provider.id,
  display_name: provider.displayName,
  protocol: provider.protocol,
  default_model: provider.defaultModel,
}));

/** A worker asks for sign-ins every few seconds. One that has not for this long is gone, and so is the program that signs in. */
const OAUTH_FLOW_SILENCE_MS = 2 * 60_000;
/** Longer than any login program waits for a person. */
const OAUTH_FLOW_LONGEST_MS = 20 * 60_000;
/** For how long a failed sign-in is news. */
const OAUTH_FAILURE_SHOWN_MS = 60 * 60_000;
/** Stands where the code was once a worker has it. The code itself is not kept, and the sign-in is still waiting for what comes of it. */
const CODE_FETCHED = "";
const ACTIVE_FLOW_STATUSES: ReadonlyArray<OAuthFlowStatus> = ["pending", "awaiting_url", "awaiting_code"];
const ENDED_FLOW_STATUSES: ReadonlySet<OAuthFlowStatus> = new Set<OAuthFlowStatus>([
  "authenticated",
  "failed",
  "cancelled",
]);
const WORKER_POLL_BATCH = 4;

/** When it was this long ago, as a row stores a time. */
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

const toFlowView = (row: ProviderOAuthFlowRow): PublicOAuthFlowView => ({
  flowId: row.flow_id,
  providerId: row.provider_id,
  status: row.status,
  authMethod: row.auth_method,
  signInUrl: row.sign_in_url,
  userCode: row.user_code,
  hasSubmittedCode: row.submitted_code !== null,
  workerId: row.worker_id,
  detailMessage: row.detail_message,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toModels = (row: ProviderCredentialRow): NonNullable<PublicProviderView["offered"]> | null => {
  const reported = Option.getOrUndefined(decodeReportedModels(row.models_json));
  return reported && row.models_reported_at ? { ...reported, reportedAt: row.models_reported_at, workerId: row.models_worker_id } : null;
};

/** Whether a provider is signed in, with the sign-in that `shownFlowFor` gives. */
const signInOf = (
  row: ProviderCredentialRow,
  flow: ProviderOAuthFlowRow | undefined,
): Pick<PublicProviderView, "oauthStatus" | "activeOAuthFlow" | "failedOAuthFlow"> => {
  const active = flow && !ENDED_FLOW_STATUSES.has(flow.status) ? toFlowView(flow) : null;
  return {
    // An older control plane stored "pending", and nobody put that right when the sign-in was cancelled.
    oauthStatus: active ? "pending" : row.oauth_status === "pending" ? "unknown" : row.oauth_status,
    activeOAuthFlow: active,
    failedOAuthFlow: flow?.status === "failed" ? toFlowView(flow) : null,
  };
};

const toPublicView = (
  row: ProviderCredentialRow,
  flow: ProviderOAuthFlowRow | undefined,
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
  oauthAccount: row.oauth_account,
  updatedAt: row.updated_at,
  ...signInOf(row, flow),
  offered: toModels(row),
});

/** A trimmed optional text field: absent keeps `current`, blank or null clears it. */
const nextText = (input: string | null | undefined, current: string | null): string | null =>
  input === undefined ? current : input?.trim() || null;

const selectProvider = (tx: ControlPlaneSqlite, providerId: string): ProviderCredentialRow | undefined =>
  tx.select().from(providerCredentials).where(eq(providerCredentials.provider_id, providerId)).get();

const selectFlow = (tx: ControlPlaneSqlite, flowId: string): ProviderOAuthFlowRow | undefined =>
  tx.select().from(providerOAuthFlows).where(eq(providerOAuthFlows.flow_id, flowId)).get();

const isActiveFlowOf = (providerId: string) =>
  and(eq(providerOAuthFlows.provider_id, providerId), inArray(providerOAuthFlows.status, ACTIVE_FLOW_STATUSES));

const updateFlow = (
  tx: ControlPlaneSqlite,
  flowId: string,
  change: Partial<Omit<ProviderOAuthFlowRow, "flow_id" | "updated_at">>,
  ts = new Date().toISOString(),
): void => {
  tx.update(providerOAuthFlows).set({ ...change, updated_at: ts }).where(eq(providerOAuthFlows.flow_id, flowId)).run();
};

/** The sign-in of a provider that is under way, or else the last one when it ended lately. */
const shownFlowFor = (tx: ControlPlaneSqlite, providerId: string): ProviderOAuthFlowRow | undefined => {
  const newest = desc(providerOAuthFlows.created_at);
  const lately = and(eq(providerOAuthFlows.provider_id, providerId), gt(providerOAuthFlows.updated_at, ago(OAUTH_FAILURE_SHOWN_MS)));
  return (
    tx.select().from(providerOAuthFlows).where(isActiveFlowOf(providerId)).orderBy(newest).limit(1).get() ??
    tx.select().from(providerOAuthFlows).where(lately).orderBy(newest).limit(1).get()
  );
};

/** The view of a provider row the transaction just wrote, with its sign-in. */
const providerView = (tx: ControlPlaneSqlite, providerId: string): PublicProviderView | null => {
  const row = selectProvider(tx, providerId);
  return row ? toPublicView(row, shownFlowFor(tx, providerId)) : null;
};

const flowView = (tx: ControlPlaneSqlite, flowId: string): PublicOAuthFlowView | null => {
  const row = selectFlow(tx, flowId);
  return row ? toFlowView(row) : null;
};

const whyItEnded = ({ status, submitted_code, updated_at }: ProviderOAuthFlowRow, silentSince: string): string => {
  if (status === "pending") return "No worker started this sign-in. Check that one is running, then start it again.";
  if (updated_at >= silentSince) return "Nobody finished this sign-in in time. Start it again.";
  return submitted_code === CODE_FETCHED
    ? "The worker did not say whether the code was right. Start the sign-in again."
    : "The worker stopped answering during this sign-in. Start it again.";
};

/**
 * Fail the sign-ins that will not end by themselves any more: no worker has said a word about one, or it takes longer
 * than any program waits. The state of the provider stays as it was, since its worker says who is signed in.
 */
const expireStaleOAuthFlows = (tx: ControlPlaneSqlite): void => {
  const silentSince = ago(OAUTH_FLOW_SILENCE_MS);
  const isStale = or(lt(providerOAuthFlows.updated_at, silentSince), lt(providerOAuthFlows.created_at, ago(OAUTH_FLOW_LONGEST_MS)));
  const stale = tx.select().from(providerOAuthFlows).where(and(inArray(providerOAuthFlows.status, ACTIVE_FLOW_STATUSES), isStale)).all();
  for (const flow of stale) {
    updateFlow(tx, flow.flow_id, { status: "failed", submitted_code: null, detail_message: whyItEnded(flow, silentSince) });
  }
};

/** Apply a worker's report on one flow. A flow that has ended keeps its final state. */
const applyFlowReport = (tx: ControlPlaneSqlite, flowId: string, input: WorkerOAuthReport, ts: string): void => {
  const existing = selectFlow(tx, flowId);
  // The login CLI killed by a cancel or timeout reports "failed" after the fact.
  if (!existing || ENDED_FLOW_STATUSES.has(existing.status)) return;
  const status = input.status ?? existing.status;
  updateFlow(
    tx,
    flowId,
    {
      status,
      sign_in_url: input.signInUrl !== undefined ? input.signInUrl : existing.sign_in_url,
      user_code: input.userCode !== undefined ? input.userCode : existing.user_code,
      detail_message: input.detailMessage !== undefined ? input.detailMessage : existing.detail_message,
      ...(ENDED_FLOW_STATUSES.has(status) ? { submitted_code: null } : {}),
    },
    ts,
  );
  // One that failed changes nothing: whoever was signed in may still be.
  if (status !== "authenticated") return;
  tx.update(providerCredentials)
    // Whose account it is, the workers say next: with this change of settings they look again, for its models too.
    .set({ oauth_status: "authenticated", oauth_account: null, auth_mode: "oauth", updated_at: ts })
    .where(eq(providerCredentials.provider_id, existing.provider_id))
    .run();
};

/** The agents domain's provider-credentials service on the control-plane database. */
export const makeProviderCredentials = (db: ControlPlaneSqlite, cipher: SecretsCipher) => {
  /** Seed the built-in providers; an existing row keeps every value an operator set. */
  const ensureDefaults = (): Effect.Effect<void, ControlPlaneError> =>
    inTransaction(db, (tx) => {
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
    });

  return {
    ensureDefaults,

    /**
     * Fail the sign-in flows nobody finished (see expireStaleOAuthFlows). The maintenance sweep
     * calls it; reads never do, so a GET writes nothing (INV-DISPATCH-023).
     */
    expireStaleOAuthFlows: (): Effect.Effect<void, ControlPlaneError> => inTransaction(db, expireStaleOAuthFlows),

    /** Every provider. Reads only (INV-DISPATCH-023). */
    listProviders: (): Effect.Effect<ReadonlyArray<PublicProviderView>, ControlPlaneError> =>
      inTransaction(
        db,
        (tx) =>
          tx
            .select()
            .from(providerCredentials)
            .orderBy(desc(providerCredentials.is_builtin), asc(providerCredentials.display_name))
            .all()
            .map((row) => toPublicView(row, shownFlowFor(tx, row.provider_id))),
        "deferred",
      ),

    createProvider: (input: CreateProviderInput): Effect.Effect<PublicProviderView, ControlPlaneError> => {
      const cleanKey = input.apiKey?.trim();
      const encrypted = cleanKey ? cipher.encrypt(cleanKey) : null;
      return inTransaction(db, (tx) =>
        toPublicView(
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
          undefined,
        ),
      );
    },

    updateProvider: (
      providerId: string,
      input: UpdateProviderInput,
    ): Effect.Effect<PublicProviderView | null, ControlPlaneError> =>
      inTransaction(db, (tx) => {
        const existing = selectProvider(tx, providerId);
        if (!existing) return null;
        const cleanKey = input.apiKey?.trim();
        const baseUrl = nextText(input.baseUrl, existing.base_url);
        // A stored key is sent to whatever base URL is set, so it may only follow a new
        // address when the caller re-enters it. Clearing the base URL is always safe.
        if (baseUrl !== null && baseUrl !== existing.base_url && existing.encrypted_api_key && !cleanKey) {
          return refuse("bad_request", "Enter the API key again to change the base URL. A saved key is never sent to a new address.");
        }
        const binaryPath = nextText(input.binaryPath, existing.binary_path);
        const homePath = nextText(input.homePath, existing.home_path);
        const isElsewhere = binaryPath !== existing.binary_path || homePath !== existing.home_path;
        tx.update(providerCredentials)
          .set({
            display_name: input.displayName?.trim() || existing.display_name,
            enabled: input.enabled ?? existing.enabled,
            auth_mode: input.authMode ?? existing.auth_mode,
            encrypted_api_key: cleanKey ? cipher.encrypt(cleanKey) : existing.encrypted_api_key,
            key_hint: cleanKey ? cipher.maskKey(cleanKey) : existing.key_hint,
            binary_path: binaryPath,
            home_path: homePath,
            base_url: baseUrl,
            default_model: nextText(input.defaultModel, existing.default_model),
            // Who was signed in there says nothing of who is here.
            ...(isElsewhere ? { oauth_status: "unknown" as const, oauth_account: null } : {}),
            updated_at: new Date().toISOString(),
          })
          .where(eq(providerCredentials.provider_id, providerId))
          .run();
        return providerView(tx, providerId);
      }),

    clearApiKey: (providerId: string): Effect.Effect<PublicProviderView | null, ControlPlaneError> =>
      inTransaction(db, (tx) => {
        if (!selectProvider(tx, providerId)) return null;
        tx.update(providerCredentials)
          .set({ encrypted_api_key: null, key_hint: null, auth_mode: "oauth", updated_at: new Date().toISOString() })
          .where(eq(providerCredentials.provider_id, providerId))
          .run();
        return providerView(tx, providerId);
      }),

    /** Delete a custom provider; false when none matched (built-in providers are never deleted). */
    deleteCustomProvider: (providerId: string): Effect.Effect<boolean, ControlPlaneError> =>
      attempt("run", () => {
        const isCustom = and(eq(providerCredentials.provider_id, providerId), eq(providerCredentials.is_builtin, false));
        return Number(db.delete(providerCredentials).where(isCustom).run().changes) > 0;
      }),

    /** Worker-only decryption: the plaintext key is returned only in api_key mode. */
    resolveForWorker: (providerId: string): Effect.Effect<WorkerCredentials, ControlPlaneError> =>
      attempt("tx", () => {
        const row = selectProvider(db, providerId);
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
      }),

    /** Start a sign-in flow on one worker's machine, or on any, cancelling any the provider already has in progress. */
    startOAuthFlow: (providerId: string, authMethod: string, workerId?: string): Effect.Effect<PublicOAuthFlowView, ControlPlaneError> =>
      inTransaction(db, (tx) => {
        const ts = new Date().toISOString();
        const provider = selectProvider(tx, providerId);
        // The worker only picks up flows for a known provider; refuse the rest up front.
        if (!provider) return refuse("not_found", `Provider "${providerId}" not found`);
        const elsewhere = infoForProtocol(provider.protocol)?.signInElsewhere;
        if (elsewhere !== undefined) return refuse("bad_request", elsewhere);
        tx.update(providerOAuthFlows)
          .set({ status: "cancelled", submitted_code: null, detail_message: "Another sign-in was started.", updated_at: ts })
          .where(isActiveFlowOf(providerId))
          .run();
        const row = tx
          .insert(providerOAuthFlows)
          .values({
            flow_id: newId("oauth", 10),
            provider_id: providerId,
            status: "pending",
            auth_method: authMethod,
            worker_id: workerId ?? null,
            detail_message: "Waiting for a worker to start the sign-in.",
            created_at: ts,
            updated_at: ts,
          })
          .returning()
          .get();
        return toFlowView(row);
      }),

    getOAuthFlow: (flowId: string): Effect.Effect<PublicOAuthFlowView | null, ControlPlaneError> =>
      attempt("tx", () => flowView(db, flowId)),

    /** Take the code that an operator got on the sign-in page, for the worker to fetch. */
    submitOAuthCode: (
      flowId: string,
      code: string,
    ): Effect.Effect<PublicOAuthFlowView | null, ControlPlaneError> =>
      inTransaction(db, (tx) => {
        const existing = selectFlow(tx, flowId);
        if (!existing) return null;
        // In each of these cases nobody would say what came of the code.
        if (ENDED_FLOW_STATUSES.has(existing.status)) return refuse("conflict", "This sign-in has ended. Start it again.");
        if (existing.status !== "awaiting_code") return refuse("conflict", "This sign-in has no page yet that gives a code. Wait for its link.");
        if (existing.user_code) return refuse("bad_request", `This sign-in takes no code here. Enter ${existing.user_code} on the sign-in page.`);
        if (!code.trim()) return refuse("bad_request", "Give the code that the sign-in page showed.");
        updateFlow(tx, flowId, { submitted_code: code.trim(), detail_message: "Checking the code." });
        return flowView(tx, flowId);
      }),

    /** Cancel a flow. One that has already ended keeps its final state. */
    cancelOAuthFlow: (flowId: string): Effect.Effect<PublicOAuthFlowView | null, ControlPlaneError> =>
      inTransaction(db, (tx) => {
        const existing = selectFlow(tx, flowId);
        if (!existing) return null;
        if (ENDED_FLOW_STATUSES.has(existing.status)) return toFlowView(existing);
        updateFlow(tx, flowId, { status: "cancelled", submitted_code: null, detail_message: "This sign-in was cancelled." });
        return flowView(tx, flowId);
      }),

    /**
     * Claim up to four pending flows that no other worker was chosen for, hand it the codes operators submitted for its
     * flows (each code is handed over once), and tell it which flows it is to have under way and which were cancelled.
     */
    pollOAuthFlowsForWorker: (workerId: string): Effect.Effect<WorkerOAuthPoll, ControlPlaneError> =>
      inTransaction(db, (tx): WorkerOAuthPoll => {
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
          .where(and(eq(providerOAuthFlows.status, "pending"), or(isNull(providerOAuthFlows.worker_id), eq(providerOAuthFlows.worker_id, workerId))))
          .orderBy(asc(providerOAuthFlows.created_at))
          .limit(WORKER_POLL_BATCH)
          .all();
        for (const flow of pending) {
          updateFlow(tx, flow.flowId, { status: "awaiting_url", worker_id: workerId, detail_message: "Starting the sign-in." }, ts);
        }

        const isOpenHere = and(eq(providerOAuthFlows.worker_id, workerId), inArray(providerOAuthFlows.status, ["awaiting_url", "awaiting_code"]));
        const open = tx.select({ flowId: providerOAuthFlows.flow_id, code: providerOAuthFlows.submitted_code }).from(providerOAuthFlows).where(isOpenHere).all();
        const submittedCodes = open.flatMap(({ flowId, code }) => (code === null || code === CODE_FETCHED ? [] : [{ flowId, code }]));
        // That its worker asks says that the program is there. With a code, only what became of that counts.
        tx.update(providerOAuthFlows).set({ updated_at: ts }).where(and(isOpenHere, isNull(providerOAuthFlows.submitted_code))).run();
        for (const { flowId } of submittedCodes) updateFlow(tx, flowId, { submitted_code: CODE_FETCHED }, ts);

        const cancelledFlowIds = tx
          .select({ flowId: providerOAuthFlows.flow_id })
          .from(providerOAuthFlows)
          .where(
            and(
              eq(providerOAuthFlows.worker_id, workerId),
              eq(providerOAuthFlows.status, "cancelled"),
              // No program runs longer.
              gt(providerOAuthFlows.created_at, ago(OAUTH_FLOW_LONGEST_MS)),
            ),
          )
          .all()
          .map(({ flowId }) => flowId);

        const instances = tx
          .select({ providerId: providerCredentials.provider_id, protocol: providerCredentials.protocol, revision: providerCredentials.updated_at })
          .from(providerCredentials)
          .where(eq(providerCredentials.enabled, true))
          .orderBy(asc(providerCredentials.provider_id))
          .all();

        return { pendingFlows: pending, submittedCodes, cancelledFlowIds, openFlowIds: open.map(({ flowId }) => flowId), instances };
      }),

    /** Record a worker's progress on a flow, and the sign-in state and the models it found for each provider. */
    updateOAuthFlowFromWorker: (input: WorkerOAuthReport): Effect.Effect<void, ControlPlaneError> =>
      inTransaction(db, (tx) => {
        const ts = new Date().toISOString();
        if (input.flowId) applyFlowReport(tx, input.flowId, input, ts);
        for (const st of input.providerStatuses ?? []) {
          // "unknown" means that the worker could not tell, as an agent did not answer or has no way to ask, so it
          // never undoes a completed sign-in. A missing account keeps the one on record. updated_at stays, as below.
          tx.update(providerCredentials)
            .set({
              oauth_status: st.oauthStatus,
              ...(typeof st.oauthAccount === "string" ? { oauth_account: st.oauthAccount } : {}),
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
      }),
  };
};

export type ProviderCredentials = ReturnType<typeof makeProviderCredentials>;
