/**
 * Webhook triggers on the control-plane SQLite database. A trigger turns a signed outside delivery
 * into a run of its factory: the HMAC signature is checked over the exact body bytes, a delivery that
 * was seen before is recognised, filters decide whether the event counts, and the payload map shapes
 * the run's input. The delivery id comes in a header the signature need not cover, so a body counts
 * once however it is labelled; a sender that means one body several times signs
 * "<delivery id>.<body>". The queue, the arm and the run are written through their owning domains
 * inside the same BEGIN IMMEDIATE transaction.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { Data, Effect, Option, Schema } from "effect";
import { parseJsonObject, resolveRunArm, seedFromKey } from "@tx-agent-kit/bandit-arms";
import { factoryRefusal, insertQueuedRootRun } from "@tx-agent-kit/factory-runs";
import { ensureIntakeQueue } from "@tx-agent-kit/queues";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { webhookDeliveries, webhookTriggers } from "./schema";
import {
  mapWebhookToFactoryPayload,
  matchesWebhookFilters,
  verifyWebhookHmacSha256,
} from "./webhook-trigger";
import {
  type WebhookDeliveryStatus,
  type WebhookFilterRule,
  WebhookFilterRuleSchema,
  type WebhookPayloadMapEntry,
  WebhookPayloadMapEntrySchema,
} from "./webhook-trigger-schema";

export type WebhookTrigger = typeof webhookTriggers.$inferSelect;
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;

/** A trigger as operators see it: the signing secret appears only as a hint. */
export interface WebhookTriggerView {
  readonly id: string;
  readonly name: string;
  readonly factoryId: string;
  readonly queueId: string;
  readonly armId: string;
  readonly secretHint: string;
  readonly signatureHeader: string;
  readonly idempotencyHeader: string;
  readonly filterRules: ReadonlyArray<WebhookFilterRule>;
  readonly payloadMap: ReadonlyArray<WebhookPayloadMapEntry>;
  readonly enabled: boolean;
  readonly totalDeliveries: number;
  readonly matchedDeliveries: number;
  readonly lastDeliveryAt: string | null;
  readonly ingestPath: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Encrypts signing secrets at rest. The control plane hands its secrets cipher in. */
export interface WebhookSecretCipher {
  readonly encrypt: (plaintext: string) => string;
  readonly decrypt: (ciphertext: string) => string | null;
  readonly maskKey: (plaintext: string) => string;
}

export interface CreateWebhookTriggerInput {
  readonly name: string;
  readonly factoryId: string;
  readonly queueId?: string;
  readonly armId?: string;
  readonly signingSecret?: string;
  readonly signatureHeader?: string;
  readonly idempotencyHeader?: string;
  readonly filterRules?: ReadonlyArray<WebhookFilterRule>;
  readonly payloadMap?: ReadonlyArray<WebhookPayloadMapEntry>;
}

export interface UpdateWebhookTriggerInput {
  readonly enabled?: boolean;
  readonly name?: string;
  readonly queueId?: string;
  readonly armId?: string;
  readonly filterRules?: ReadonlyArray<WebhookFilterRule>;
}

export interface WebhookDeliveryOutcome {
  readonly status: WebhookDeliveryStatus;
  readonly runId?: string;
  readonly detail: string;
}

export interface IngestDeliveryInput {
  readonly triggerId: string;
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** An operator's test: the key it is logged under. Nothing is signed, and its body may still come for real. */
  readonly testKey?: string;
}

export class WebhookTriggerError extends Data.TaggedError("WebhookTriggerError")<{
  readonly code: "bad_request" | "conflict" | "db_error";
  readonly message: string;
}> {}

/** Webhook-created intake queues start with these AIMD bounds. */
const WEBHOOK_QUEUE = { maxConcurrency: 3, cwnd: 1, ssthresh: 3 } as const;
const DELIVERY_LIST_MAX = 100;

const decodeFilterRules = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(WebhookFilterRuleSchema)));
const decodePayloadMap = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(WebhookPayloadMapEntrySchema)));

const filterRulesOf = (row: WebhookTrigger): ReadonlyArray<WebhookFilterRule> =>
  Option.getOrElse(decodeFilterRules(row.filter_rules_json), () => []);

const payloadMapOf = (row: WebhookTrigger): ReadonlyArray<WebhookPayloadMapEntry> =>
  Option.getOrElse(decodePayloadMap(row.payload_map_json), () => []);

const shortId = (prefix: string): string => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;

const toView = (row: WebhookTrigger): WebhookTriggerView => ({
  id: row.id,
  name: row.name,
  factoryId: row.factory_id,
  queueId: row.queue_id,
  armId: row.arm_id,
  secretHint: row.secret_hint,
  signatureHeader: row.signature_header,
  idempotencyHeader: row.idempotency_header,
  filterRules: filterRulesOf(row),
  payloadMap: payloadMapOf(row),
  enabled: row.enabled,
  totalDeliveries: row.total_deliveries,
  matchedDeliveries: row.matched_deliveries,
  lastDeliveryAt: row.last_delivery_at,
  ingestPath: `/v1/webhooks/${encodeURIComponent(row.id)}/ingest`,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** Run a synchronous Drizzle body, reporting driver failures (a duplicate id is a conflict). */
const attempt = <A>(op: string, body: () => A): Effect.Effect<A, WebhookTriggerError> =>
  Effect.try({
    try: body,
    catch: (err) => new WebhookTriggerError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** Fails with the rule a transaction body reported, or succeeds with its value. */
const orFail = <A>(result: A | WebhookTriggerError): Effect.Effect<A, WebhookTriggerError> =>
  result instanceof WebhookTriggerError ? Effect.fail(result) : Effect.succeed(result);

const selectTrigger = (db: ControlPlaneSqlite, id: string): WebhookTrigger | undefined =>
  db.select().from(webhookTriggers).where(eq(webhookTriggers.id, id)).get();

/** Record a delivery and, when its filters match, enqueue a run, all in the caller's transaction. */
const ingestInTx = (
  tx: ControlPlaneSqlite,
  cipher: WebhookSecretCipher,
  params: IngestDeliveryInput,
): WebhookDeliveryOutcome | WebhookTriggerError => {
  const now = new Date().toISOString();
  const trigger = selectTrigger(tx, params.triggerId);
  if (!trigger) return { status: "not_found", detail: "Webhook trigger not found" };
  if (!trigger.enabled) return { status: "disabled", detail: "Webhook trigger is paused" };

  const deliveryId = params.testKey ?? params.headers[trigger.idempotency_header.toLowerCase()]?.trim();
  // What the signature covers is taken once, so neither another delivery id nor another place to split them makes it new.
  let signedText: string | undefined;
  if (params.testKey === undefined) {
    const secret = cipher.decrypt(trigger.encrypted_secret);
    const signature = params.headers[trigger.signature_header.toLowerCase()];
    const signs = (text: string) => secret !== null && verifyWebhookHmacSha256(text, secret, signature);
    signedText = [...(deliveryId ? [`${deliveryId}.${params.rawBody}`] : []), params.rawBody].find(signs);
    if (signedText === undefined) {
      return { status: "unauthorized", detail: `Invalid HMAC-SHA256 signature in ${trigger.signature_header}` };
    }
  }

  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const deliveryKey = deliveryId || `sha_${sha256(params.rawBody).slice(0, 24)}`;
  const signedSha256 = signedText === undefined ? null : sha256(signedText);

  const earlier = tx
    .select({ enqueued_run_id: webhookDeliveries.enqueued_run_id })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.trigger_id, trigger.id),
        or(eq(webhookDeliveries.delivery_key, deliveryKey), signedSha256 === null ? undefined : eq(webhookDeliveries.signed_sha256, signedSha256)),
      ),
    )
    .get();
  if (earlier) {
    return {
      status: "duplicate",
      ...(earlier.enqueued_run_id ? { runId: earlier.enqueued_run_id } : {}),
      detail: `Duplicate delivery "${deliveryKey}" ignored idempotently`,
    };
  }

  // Refused before anything is recorded, so the sender's next try is not taken for a duplicate.
  const refusal = factoryRefusal(tx, trigger.factory_id);
  if (refusal !== undefined) return new WebhookTriggerError({ code: "bad_request", message: refusal });

  // Filters and payload mapping read fields, so anything but a JSON object counts as {}.
  const payload = parseJsonObject(params.rawBody);
  const filterCheck = matchesWebhookFilters(payload, filterRulesOf(trigger));

  tx.update(webhookTriggers)
    .set({ total_deliveries: sql`${webhookTriggers.total_deliveries} + 1`, last_delivery_at: now, updated_at: now })
    .where(eq(webhookTriggers.id, trigger.id))
    .run();

  const logId = shortId("whd");
  if (!filterCheck.matched) {
    const detail = `Filtered out (failed rule: ${filterCheck.failedRule ?? "filter"})`;
    tx.insert(webhookDeliveries)
      .values({
        id: logId,
        trigger_id: trigger.id,
        delivery_key: deliveryKey,
        signed_sha256: signedSha256,
        status: "filtered",
        enqueued_run_id: null,
        detail,
        created_at: now,
      })
      .run();
    return { status: "filtered", detail };
  }

  const mapped = mapWebhookToFactoryPayload(payload, payloadMapOf(trigger));

  // 'auto' samples the factory's active arms the way schedules do, seeded by the delivery.
  // The arm's config travels with the run so the worker applies the arm's treatment.
  const arm = resolveRunArm(tx, trigger.factory_id, trigger.arm_id, seedFromKey(`${trigger.id}:${deliveryKey}`));

  const runId = shortId("whrun");
  const title =
    (typeof mapped["topic"] === "string" && mapped["topic"]) ||
    (typeof mapped["title"] === "string" && mapped["title"]) ||
    `${trigger.name} (${deliveryKey.slice(0, 12)})`;
  const inputSha256 = createHash("sha256").update(JSON.stringify(mapped)).digest("hex");

  // Claim only takes runs whose queue row exists, so make sure the trigger's queue does.
  ensureIntakeQueue(tx, { id: trigger.queue_id, ...WEBHOOK_QUEUE, updatedAt: now });
  insertQueuedRootRun(tx, {
    id: runId,
    factoryId: trigger.factory_id,
    queueId: trigger.queue_id,
    armId: arm.armId,
    title: title.slice(0, 120),
    inputSha256,
    priority: "normal",
    manifestJson: JSON.stringify({
      runId,
      factoryId: trigger.factory_id,
      armId: arm.armId,
      inputSha256,
      trigger: { kind: "webhook", triggerId: trigger.id, deliveryKey },
      config: arm.config,
      payload: mapped,
      createdAt: now,
    }),
    createdAt: now,
  });

  tx.insert(webhookDeliveries)
    .values({
      id: logId,
      trigger_id: trigger.id,
      delivery_key: deliveryKey,
      signed_sha256: signedSha256,
      status: "enqueued",
      enqueued_run_id: runId,
      detail: `Enqueued run ${runId} on ${trigger.factory_id}`,
      created_at: now,
    })
    .run();

  tx.update(webhookTriggers)
    .set({ matched_deliveries: sql`${webhookTriggers.matched_deliveries} + 1`, updated_at: now })
    .where(eq(webhookTriggers.id, trigger.id))
    .run();

  return { status: "enqueued", runId, detail: `Enqueued run ${runId}` };
};

/** The webhook triggers service on the control-plane database. */
export const makeWebhookTriggers = (db: ControlPlaneSqlite, cipher: WebhookSecretCipher) => ({
  listTriggers: (): Effect.Effect<ReadonlyArray<WebhookTriggerView>, WebhookTriggerError> =>
    attempt("all", () => db.select().from(webhookTriggers).orderBy(desc(webhookTriggers.created_at)).all()).pipe(
      Effect.map((rows) => rows.map(toView)),
    ),

  /** Create a trigger. Its plaintext signing secret is returned this once; only a hint is kept readable. */
  createTrigger: (
    input: CreateWebhookTriggerInput,
  ): Effect.Effect<{ readonly trigger: WebhookTriggerView; readonly signingSecretOnce: string }, WebhookTriggerError> => {
    const factoryId = input.factoryId.trim();
    return attempt("tx", () =>
      db.transaction(
        (tx) => {
          // A trigger for a factory that cannot run would accept deliveries for nothing.
          const refusal = factoryRefusal(tx, factoryId);
          if (refusal !== undefined) return new WebhookTriggerError({ code: "bad_request", message: refusal });
          const now = new Date().toISOString();
          const id = shortId("wh");
          const signingSecret =
            input.signingSecret?.trim() ||
            `whsec_${Array.from(randomBytes(20), (b) => b.toString(16).padStart(2, "0")).join("")}`;
          tx.insert(webhookTriggers)
            .values({
              id,
              name: input.name.trim(),
              factory_id: factoryId,
              queue_id: input.queueId?.trim() || "default",
              arm_id: input.armId?.trim() || "auto",
              encrypted_secret: cipher.encrypt(signingSecret),
              secret_hint: cipher.maskKey(signingSecret),
              signature_header: (input.signatureHeader?.trim() || "x-factorify-signature").toLowerCase(),
              idempotency_header: (input.idempotencyHeader?.trim() || "x-delivery-id").toLowerCase(),
              filter_rules_json: JSON.stringify(input.filterRules ?? []),
              payload_map_json: JSON.stringify(input.payloadMap ?? []),
              enabled: true,
              created_at: now,
              updated_at: now,
            })
            .run();
          const row = selectTrigger(tx, id);
          return row
            ? { trigger: toView(row), signingSecretOnce: signingSecret }
            : new WebhookTriggerError({ code: "db_error", message: `Webhook trigger "${id}" was not kept` });
        },
        { behavior: "immediate" },
      ),
    ).pipe(
      Effect.flatMap(orFail),
    );
  },

  /** Apply the given changes; an absent field keeps its value. Null when the trigger does not exist. */
  updateTrigger: (id: string, patch: UpdateWebhookTriggerInput): Effect.Effect<WebhookTriggerView | null, WebhookTriggerError> =>
    attempt("tx", () =>
      db.transaction(
        (tx) => {
          const existing = selectTrigger(tx, id);
          if (!existing) return undefined;
          tx.update(webhookTriggers)
            .set({
              name: patch.name?.trim() || existing.name,
              queue_id: patch.queueId?.trim() || existing.queue_id,
              arm_id: patch.armId?.trim() || existing.arm_id,
              filter_rules_json: patch.filterRules ? JSON.stringify(patch.filterRules) : existing.filter_rules_json,
              enabled: patch.enabled ?? existing.enabled,
              updated_at: new Date().toISOString(),
            })
            .where(eq(webhookTriggers.id, id))
            .run();
          return selectTrigger(tx, id);
        },
        { behavior: "immediate" },
      ),
    ).pipe(Effect.map((row) => (row ? toView(row) : null))),

  /** Delete a trigger and its delivery log. Runs it already created are kept. */
  deleteTrigger: (id: string): Effect.Effect<boolean, WebhookTriggerError> =>
    attempt("tx", () =>
      db.transaction(
        (tx) => {
          tx.delete(webhookDeliveries).where(eq(webhookDeliveries.trigger_id, id)).run();
          return Number(tx.delete(webhookTriggers).where(eq(webhookTriggers.id, id)).run().changes) > 0;
        },
        { behavior: "immediate" },
      ),
    ),

  /** A trigger's most recent deliveries, newest first (1 to 100, 25 by default). */
  listDeliveries: (triggerId: string, limit = 25): Effect.Effect<ReadonlyArray<WebhookDelivery>, WebhookTriggerError> =>
    attempt("all", () =>
      db
        .select()
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.trigger_id, triggerId))
        .orderBy(desc(webhookDeliveries.created_at))
        .limit(Math.max(1, Math.min(DELIVERY_LIST_MAX, limit)))
        .all(),
    ),

  /**
   * Accept a delivery: check its HMAC-SHA256 signature over the exact body, recognise one that was
   * taken before, apply the filters, map the payload into the factory's input and enqueue a run,
   * atomically.
   */
  ingestDelivery: (params: IngestDeliveryInput): Effect.Effect<WebhookDeliveryOutcome, WebhookTriggerError> =>
    attempt("tx", () => db.transaction((tx) => ingestInTx(tx, cipher, params), { behavior: "immediate" })).pipe(
      Effect.flatMap(orFail),
    ),
});

export type WebhookTriggers = ReturnType<typeof makeWebhookTriggers>;
