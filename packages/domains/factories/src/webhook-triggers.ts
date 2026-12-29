/**
 * Webhook triggers on the control-plane SQLite database. A trigger turns a signed outside delivery
 * into a run of its factory: the HMAC signature is checked over the exact body bytes, a delivery that
 * was seen before is recognised, filters decide whether the event counts, and the payload map shapes
 * the run's input. The delivery id comes in a header the signature need not cover, so a body counts
 * once however it is labelled; a sender that means one body several times signs
 * "<delivery id>.<body>". A delivery id counts once too, whatever its body, so a sender that changes a
 * body to send it again makes no second run. The queue, the arm and the run are written through their owning domains
 * inside the same BEGIN IMMEDIATE transaction.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { currentPacing, type PacingSettings, resolveRunArm, seedFromKey } from "@domains/bandit-arms";
import { factoryRefusal, inputMisfit, insertQueuedRootRun, workspaceStartRefusal } from "@domains/factory-runs";
import { ensureIntakeQueue } from "@domains/queues";
import {
  attempt,
  type ControlPlaneError,
  type ControlPlaneSqlite,
  inTransaction,
  newHexId,
  parseJsonObject,
  refuse,
  type SecretsCipher,
} from "@factorify/runtime";
import { webhookDeliveries, webhookTriggers } from "./schema";
import type { CreateWebhookTriggerInput, UpdateWebhookTriggerInput } from "./trigger-inputs";
import { payloadMapMisfit } from "./trigger-fit";
import { targetAfter } from "./trigger-target";
import { matchesWebhookFilters } from "./webhook-filter";
import { mapWebhookToFactoryPayload, verifyWebhookHmacSha256 } from "./webhook-trigger";
import {
  isHeaderName,
  type WebhookDeliveryOutcome,
  type WebhookFilterRule,
  WebhookFilterRuleSchema,
  type WebhookPayloadMapEntry,
  WebhookPayloadMapEntrySchema,
  type WebhookTriggerView,
} from "./webhook-trigger-schema";

export type WebhookTrigger = typeof webhookTriggers.$inferSelect;
type WebhookDelivery = typeof webhookDeliveries.$inferSelect;

interface IngestDeliveryInput {
  readonly triggerId: string;
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** An operator's test: the key it is logged under. Nothing is signed, and its body may still come for real. */
  readonly testKey?: string;
}

const decodeFilterRules = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(WebhookFilterRuleSchema)));
const decodePayloadMap = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(WebhookPayloadMapEntrySchema)));

const filterRulesOf = (row: WebhookTrigger): ReadonlyArray<WebhookFilterRule> =>
  Option.getOrElse(decodeFilterRules(row.filter_rules_json), () => []);

const payloadMapOf = (row: WebhookTrigger): ReadonlyArray<WebhookPayloadMapEntry> =>
  Option.getOrElse(decodePayloadMap(row.payload_map_json), () => []);

/** Why nothing that a trigger is sent could run in this factory. */
const obstacleOf = (db: ControlPlaneSqlite, factoryId: string, map: ReadonlyArray<WebhookPayloadMapEntry>): string | undefined =>
  factoryRefusal(db, factoryId) ?? payloadMapMisfit(db, factoryId, map);

const toView = (db: ControlPlaneSqlite, row: WebhookTrigger): WebhookTriggerView => ({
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
  obstacle: obstacleOf(db, row.factory_id, payloadMapOf(row)) ?? null,
  workspaceId: row.workspace_id,
});

const selectTrigger = (db: ControlPlaneSqlite, id: string): WebhookTrigger | undefined =>
  db.select().from(webhookTriggers).where(eq(webhookTriggers.id, id)).get();

/** Record a delivery and, when its filters match, enqueue a run, all in the caller's transaction. */
const ingestInTx = (
  tx: ControlPlaneSqlite,
  cipher: SecretsCipher,
  params: IngestDeliveryInput,
  pacingSettings: PacingSettings,
): WebhookDeliveryOutcome | ControlPlaneError => {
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

  // Two lookups, each with its own index: SQLite reads every delivery of the trigger for one that asks for either.
  const deliveryWith = (condition: SQL) =>
    tx
      .select({ enqueued_run_id: webhookDeliveries.enqueued_run_id })
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.trigger_id, trigger.id), condition))
      .get();
  const earlier =
    deliveryWith(eq(webhookDeliveries.delivery_key, deliveryKey)) ??
    (signedSha256 === null ? undefined : deliveryWith(eq(webhookDeliveries.signed_sha256, signedSha256)));
  if (earlier) {
    return {
      status: "duplicate",
      ...(earlier.enqueued_run_id ? { runId: earlier.enqueued_run_id } : {}),
      detail: `Duplicate delivery "${deliveryKey}" ignored idempotently`,
    };
  }

  // Filters and payload mapping read fields, so anything but a JSON object counts as {}.
  const payload = parseJsonObject(params.rawBody);
  const filterCheck = matchesWebhookFilters(payload, filterRulesOf(trigger));
  const mapped = mapWebhookToFactoryPayload(payload, payloadMapOf(trigger));

  // Refused before anything is recorded, so the sender's next try is not taken for a duplicate.
  const refusal = factoryRefusal(tx, trigger.factory_id);
  if (refusal !== undefined) return refuse("bad_request", refusal);
  const misfit = filterCheck.matched ? inputMisfit(tx, trigger.factory_id)(mapped) : undefined;
  if (misfit !== undefined) return refuse("bad_request", `This delivery ${misfit}`);
  // A workspace that has spent its month starts nothing (INV-DISPATCH-120). The sender may try again once it is raised.
  const overBudget = filterCheck.matched ? workspaceStartRefusal(tx, trigger.workspace_id, now) : undefined;
  // Whoever sends the delivery is another system, and is told that much and no more: not what the workspace spent.
  if (overBudget !== undefined) return params.testKey === undefined ? refuse("budget_exceeded", "The workspace that this webhook starts runs for has used up its budget for the month") : overBudget;

  tx.update(webhookTriggers)
    .set({
      total_deliveries: sql`${webhookTriggers.total_deliveries} + 1`,
      matched_deliveries: sql`${webhookTriggers.matched_deliveries} + ${filterCheck.matched ? 1 : 0}`,
      last_delivery_at: now,
      updated_at: now,
    })
    .where(eq(webhookTriggers.id, trigger.id))
    .run();

  const log = (status: "enqueued" | "filtered", enqueuedRunId: string | null, detail: string) =>
    tx
      .insert(webhookDeliveries)
      .values({
        id: newHexId("whd", 10),
        trigger_id: trigger.id,
        delivery_key: deliveryKey,
        signed_sha256: signedSha256,
        status,
        enqueued_run_id: enqueuedRunId,
        detail,
        created_at: now,
      })
      .run();
  if (!filterCheck.matched) {
    const detail = `Left out by the filter: ${filterCheck.because ?? "a rule"}`;
    log("filtered", null, detail);
    return { status: "filtered", detail };
  }

  // 'auto' samples the factory's active arms the way schedules do, seeded by the delivery.
  // The arm's config travels with the run so the worker applies the arm's treatment.
  const arm = resolveRunArm(tx, trigger.factory_id, trigger.arm_id, currentPacing(tx, pacingSettings), seedFromKey(`${trigger.id}:${deliveryKey}`));

  const runId = newHexId("whrun", 10);
  const title =
    (typeof mapped["topic"] === "string" && mapped["topic"]) ||
    (typeof mapped["title"] === "string" && mapped["title"]) ||
    `${trigger.name} (${deliveryKey.slice(0, 12)})`;
  const inputSha256 = sha256(JSON.stringify(mapped));

  // Claim only takes runs whose queue row exists, so make sure the trigger's queue does.
  ensureIntakeQueue(tx, { id: trigger.queue_id, updatedAt: now });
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
      ...arm.why,
      inputSha256,
      trigger: { kind: "webhook", triggerId: trigger.id, deliveryKey },
      config: arm.config,
      payload: mapped,
      createdAt: now,
    }),
    workspaceId: trigger.workspace_id,
    createdAt: now,
  });

  log("enqueued", runId, `Enqueued run ${runId} on ${trigger.factory_id}`);

  return { status: "enqueued", runId, detail: `Enqueued run ${runId}` };
};

/** The webhook triggers service on the control-plane database. The settings of pacing are read for each delivery. */
export const makeWebhookTriggers = (db: ControlPlaneSqlite, cipher: SecretsCipher, pacingSettings: () => PacingSettings) => ({
  listTriggers: (): Effect.Effect<ReadonlyArray<WebhookTriggerView>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select()
        .from(webhookTriggers)
        .orderBy(desc(webhookTriggers.created_at))
        .all()
        .map((row) => toView(db, row)),
    ),

  /** Create a trigger. Its plaintext signing secret is returned this once; only a hint is kept readable. */
  createTrigger: (
    input: CreateWebhookTriggerInput,
  ): Effect.Effect<{ readonly trigger: WebhookTriggerView; readonly signingSecretOnce: string }, ControlPlaneError> => {
    const name = input.name.trim();
    const factoryId = input.factoryId.trim();
    const signatureHeader = (input.signatureHeader?.trim() || "x-factorify-signature").toLowerCase();
    const idempotencyHeader = (input.idempotencyHeader?.trim() || "x-delivery-id").toLowerCase();
    return inTransaction(db, (tx) => {
      if (name === "") return refuse("bad_request", "A webhook needs a name");
      const unusable = [signatureHeader, idempotencyHeader].find((header) => !isHeaderName(header));
      if (unusable !== undefined) return refuse("bad_request", `"${unusable}" cannot be the name of a header`);
      // A trigger for a factory that cannot run would accept deliveries for nothing.
      const refusal = obstacleOf(tx, factoryId, input.payloadMap ?? []);
      if (refusal !== undefined) return refuse("bad_request", refusal);
      const now = new Date().toISOString();
      const signingSecret =
        input.signingSecret?.trim() ||
        `whsec_${randomBytes(20).toString("hex")}`;
      const row = tx
        .insert(webhookTriggers)
        .values({
          id: newHexId("wh", 10),
          name,
          factory_id: factoryId,
          queue_id: input.queueId?.trim() || "default",
          arm_id: input.armId?.trim() || "auto",
          encrypted_secret: cipher.encrypt(signingSecret),
          secret_hint: cipher.maskKey(signingSecret),
          signature_header: signatureHeader,
          idempotency_header: idempotencyHeader,
          filter_rules_json: JSON.stringify(input.filterRules ?? []),
          payload_map_json: JSON.stringify(input.payloadMap ?? []),
          workspace_id: input.workspaceId ?? null,
          enabled: true,
          created_at: now,
          updated_at: now,
        })
        .returning()
        .get();
      return { trigger: toView(tx, row), signingSecretOnce: signingSecret };
    });
  },

  /** Apply the given changes; an absent field keeps its value. Null when the trigger does not exist. */
  updateTrigger: (id: string, patch: UpdateWebhookTriggerInput): Effect.Effect<WebhookTriggerView | null, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      const existing = selectTrigger(tx, id);
      if (!existing) return null;
      const target = targetAfter(existing, patch);
      // One whose factory is gone can still be renamed, paused or moved, only not to what cannot run.
      const isAsBefore = target.factory_id === existing.factory_id && patch.payloadMap === undefined;
      const refusal = isAsBefore ? undefined : obstacleOf(tx, target.factory_id, patch.payloadMap ?? payloadMapOf(existing));
      if (refusal !== undefined) return refuse("bad_request", refusal);
      const changed = tx
        .update(webhookTriggers)
        .set({
          name: patch.name?.trim() || existing.name,
          ...target,
          filter_rules_json: patch.filterRules ? JSON.stringify(patch.filterRules) : existing.filter_rules_json,
          payload_map_json: patch.payloadMap ? JSON.stringify(patch.payloadMap) : existing.payload_map_json,
          // Null takes it away, and a patch that does not name it keeps it.
          workspace_id: patch.workspaceId === undefined ? existing.workspace_id : patch.workspaceId,
          enabled: patch.enabled ?? existing.enabled,
          updated_at: new Date().toISOString(),
        })
        .where(eq(webhookTriggers.id, id))
        .returning()
        .get();
      return toView(tx, changed);
    }),

  /** Delete a trigger and its delivery log. Runs it already created are kept. */
  deleteTrigger: (id: string): Effect.Effect<boolean, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      tx.delete(webhookDeliveries).where(eq(webhookDeliveries.trigger_id, id)).run();
      return Number(tx.delete(webhookTriggers).where(eq(webhookTriggers.id, id)).run().changes) > 0;
    }),

  /** A trigger's 25 most recent deliveries, newest first. */
  listDeliveries: (triggerId: string): Effect.Effect<ReadonlyArray<WebhookDelivery>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select()
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.trigger_id, triggerId))
        .orderBy(desc(webhookDeliveries.created_at))
        .limit(25)
        .all(),
    ),

  /**
   * Accept a delivery: check its HMAC-SHA256 signature over the exact body, recognise one that was
   * taken before, apply the filters, map the payload into the factory's input and enqueue a run,
   * atomically.
   */
  ingestDelivery: (params: IngestDeliveryInput): Effect.Effect<WebhookDeliveryOutcome, ControlPlaneError> =>
    inTransaction(db, (tx) => ingestInTx(tx, cipher, params, pacingSettings())),
});

export type WebhookTriggers = ReturnType<typeof makeWebhookTriggers>;
