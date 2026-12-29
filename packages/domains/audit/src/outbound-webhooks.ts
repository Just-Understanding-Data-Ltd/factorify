/**
 * Outbound webhooks on the control-plane SQLite database: who is told of what runs do, and the deliveries that tell
 * them. Nothing here sends anything. The event log is read for what is new, which makes a delivery for each webhook
 * that wants to hear of it, in the same transaction that moves on the place in the log: an event is told of once,
 * also when the control plane stops in between (INV-DISPATCH-123). Whoever sends takes the first delivery that waits
 * of each webhook, so a webhook hears of things in the order they happened, and one that cannot be reached holds up
 * nobody but itself (INV-DISPATCH-125).
 */
import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, exists, getTableColumns, gt, inArray, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { approvalGates, factoryEvents, factoryRuns } from "@domains/factory-runs/schema";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, DAY_MS, inTransaction, newHexId, parseJsonObject, refuse, type SecretsCipher } from "@factorify/runtime";
import {
  EVERY_WORKSPACE,
  type OutboundWebhookBody,
  type OutboundWebhookCreateInput,
  type OutboundWebhookDelivery,
  type OutboundWebhookEvent,
  OutboundWebhookEventSchema,
  type OutboundWebhookUpdateInput,
  type OutboundWebhookView,
  PING_EVENT,
} from "./outbound-webhook-schema";
import { outboundWebhookCursor, outboundWebhookDeliveries, outboundWebhooks } from "./schema";
import { readWebhookAddress } from "./webhook-address";

export type OutboundWebhookRow = typeof outboundWebhooks.$inferSelect;
export type OutboundWebhookDeliveryRow = typeof outboundWebhookDeliveries.$inferSelect;

/** The tables of the outbound webhooks, for the database to be made with. */
export const OUTBOUND_WEBHOOKS_DDL = `
CREATE TABLE IF NOT EXISTS outbound_webhooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  workspace_id TEXT,
  events_json TEXT NOT NULL,
  encrypted_secret TEXT NOT NULL,
  secret_hint TEXT NOT NULL,
  workbench_url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  start_seq INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_status TEXT,
  last_error TEXT,
  last_attempt_at TEXT,
  last_success_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  run_id TEXT,
  body_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  response_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outbound_deliveries_event ON outbound_webhook_deliveries(webhook_id, event_id);
CREATE INDEX IF NOT EXISTS idx_outbound_deliveries_lane ON outbound_webhook_deliveries(webhook_id, status, event_seq);
CREATE INDEX IF NOT EXISTS idx_outbound_deliveries_created ON outbound_webhook_deliveries(created_at);
CREATE TABLE IF NOT EXISTS outbound_webhook_cursor (
  name TEXT PRIMARY KEY,
  event_seq INTEGER NOT NULL
);
`;

/** No more webhooks than this: each is a lane of its own for whoever sends. */
export const MAX_OUTBOUND_WEBHOOKS = 100;
/** How long after each try that failed the next one is made. One more failure after the last gives the delivery up. */
export const RETRY_DELAYS_SEC: ReadonlyArray<number> = [30, 120, 600, 1800, 7200, 21_600, 43_200];
/** An event older than this is told to nobody: it is from before a long stop, or came with the work of another control plane. */
const MAX_EVENT_AGE_MS = DAY_MS;
/** How many events of the log one pass looks at. */
const EVENTS_PER_PASS = 500;
/**
 * After so many deliveries one pass looks at no further event: it is one transaction, and while it writes, the control
 * plane answers nobody. The next pass, a moment later, goes on from there.
 */
export const DELIVERIES_PER_PASS = 1000;
/** What is kept of why a try failed. */
const ERROR_MAX = 300;
/** After so many tries in a row that failed, of whatever deliveries, a webhook is turned off: nobody is listening. */
export const MAX_CONSECUTIVE_FAILURES = 20;
/** How much of a run's title, and of why it failed, a delivery carries. A webhook is told that it happened, not all of it. */
const TITLE_MAX = 300;
const REASON_MAX = 2000;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const clipped = (text: string | null, max: number): string | null => (text === null ? null : clip(text, max));

const decodeEvents = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(OutboundWebhookEventSchema)));
const eventsOf = (row: Pick<OutboundWebhookRow, "events_json">): ReadonlyArray<OutboundWebhookEvent> => Option.getOrElse(decodeEvents(row.events_json), () => []);

const pendingOf = (db: ControlPlaneSqlite, webhookId: string): number =>
  db
    .select({ n: sql`COUNT(*)`.mapWith(Number) })
    .from(outboundWebhookDeliveries)
    .where(and(eq(outboundWebhookDeliveries.webhook_id, webhookId), eq(outboundWebhookDeliveries.status, "pending")))
    .get()?.n ?? 0;

const toView = (db: ControlPlaneSqlite, row: OutboundWebhookRow): OutboundWebhookView => ({
  id: row.id,
  name: row.name,
  url: row.url,
  workspaceId: row.workspace_id ?? EVERY_WORKSPACE,
  events: eventsOf(row),
  secretHint: row.secret_hint,
  workbenchUrl: row.workbench_url,
  enabled: row.enabled,
  failureCount: row.failure_count,
  lastStatus: row.last_status,
  lastError: row.last_error,
  lastAttemptAt: row.last_attempt_at,
  lastSuccessAt: row.last_success_at,
  pendingDeliveries: pendingOf(db, row.id),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toDelivery = (row: Omit<OutboundWebhookDeliveryRow, "body_json" | "event_id" | "event_seq">): OutboundWebhookDelivery => ({
  id: row.id,
  webhookId: row.webhook_id,
  eventType: row.event_type,
  runId: row.run_id,
  status: row.status,
  attempts: row.attempts,
  nextAttemptAt: row.next_attempt_at,
  responseStatus: row.response_status,
  lastError: row.last_error,
  createdAt: row.created_at,
  finishedAt: row.finished_at,
});

const findWebhook = (db: ControlPlaneSqlite, id: string): OutboundWebhookRow | undefined => db.select().from(outboundWebhooks).where(eq(outboundWebhooks.id, id)).get();

const notFound = (id: string): ControlPlaneError => refuse("not_found", `There is no outbound webhook "${id}"`);

/** A new signing secret. It is told once, and kept encrypted. */
const newSecret = (): string => `whsec_${randomBytes(24).toString("hex")}`;

/** What is kept of where people reach the workbench, or why it cannot be that. */
const readWorkbenchUrl = (address: string | null | undefined): { readonly kept: string | null } | string => {
  if (address === null || address === undefined || address.trim() === "") return { kept: null };
  if (!URL.canParse(address)) return `"${address}" is no address. Give the address of the workbench, such as https://factory.example.com`;
  const url = new URL(address);
  if (url.protocol !== "http:" && url.protocol !== "https:") return "The address of the workbench begins with http:// or https://";
  if (url.username !== "" || url.password !== "") return "Leave the user name and the password out of the address of the workbench";
  return { kept: `${url.origin}${url.pathname.replace(/\/+$/, "")}` };
};

/** The events as they are kept, or why these cannot be. */
const readEvents = (events: ReadonlyArray<OutboundWebhookEvent>): string | ControlPlaneError =>
  events.length === 0 ? refuse("bad_request", "Name at least one event for the webhook to be told of") : JSON.stringify([...new Set(events)]);

/** The workspace as it is kept: null for every run. */
const keptWorkspace = (workspaceId: string | undefined): string | null => (workspaceId === undefined || workspaceId === EVERY_WORKSPACE ? null : workspaceId);

/** What was set up wrongly in a webhook, or undefined. `allowPrivate` is whether an address may lead to a private network. */
type Checked<A> = A | ControlPlaneError;

/** Make a webhook. Answers it with its signing secret, which is told this once. Joins the caller's transaction. */
export const createOutboundWebhook = (
  db: ControlPlaneSqlite,
  cipher: SecretsCipher,
  input: OutboundWebhookCreateInput,
  { allowPrivate, at }: { readonly allowPrivate: boolean; readonly at: string },
): Checked<{ readonly webhook: OutboundWebhookView; readonly signingSecretOnce: string }> => {
  const target = readWebhookAddress(input.url, allowPrivate);
  if (typeof target === "string") return refuse("bad_request", target);
  const events = readEvents(input.events);
  if (typeof events !== "string") return events;
  const workbench = readWorkbenchUrl(input.workbenchUrl);
  if (typeof workbench === "string") return refuse("bad_request", workbench);
  const count = db.select({ n: sql`COUNT(*)`.mapWith(Number) }).from(outboundWebhooks).get()?.n ?? 0;
  if (count >= MAX_OUTBOUND_WEBHOOKS) return refuse("conflict", `There are ${count} outbound webhooks already, which is the most. Delete one that is not needed first`);
  // What happened before there was anybody to tell is not told: neither by where the log is read from, when nobody
  // reads it now, nor to this webhook, when others do and the reading is a moment behind.
  startAtNewest(db);
  const secret = newSecret();
  const [row] = db
    .insert(outboundWebhooks)
    .values({
      id: newHexId("owh", 12),
      name: input.name.trim(),
      url: target.url.href,
      workspace_id: keptWorkspace(input.workspaceId),
      events_json: events,
      encrypted_secret: cipher.encrypt(secret),
      secret_hint: cipher.maskKey(secret),
      workbench_url: workbench.kept,
      enabled: input.enabled ?? true,
      start_seq: newestSeq(db),
      created_at: at,
      updated_at: at,
    })
    .returning()
    .all();
  if (!row) return refuse("db_error", "The webhook was not kept");
  return { webhook: toView(db, row), signingSecretOnce: secret };
};

/** Why a delivery that waited was given up when its webhook was changed. */
const NO_LONGER_WANTED = "The webhook was changed before this was sent, and is no longer told of it";

/**
 * Give up what waits for a webhook and is not for it as it is now: of a run of another workspace, or of an event that
 * it is no longer told of. A webhook that is given another workspace, and perhaps another address with it, must not
 * carry what the workspace before did to whoever listens now. A ping is of no run, and stays.
 */
const dropUnwanted = (db: ControlPlaneSqlite, webhook: OutboundWebhookRow, at: string): void => {
  const ofWorkspace = webhook.workspace_id === null ? undefined : db.select({ id: factoryRuns.id }).from(factoryRuns).where(eq(factoryRuns.workspace_id, webhook.workspace_id));
  db.update(outboundWebhookDeliveries)
    .set({ status: "failed", next_attempt_at: null, last_error: NO_LONGER_WANTED, finished_at: at })
    .where(
      and(
        eq(outboundWebhookDeliveries.webhook_id, webhook.id),
        eq(outboundWebhookDeliveries.status, "pending"),
        ne(outboundWebhookDeliveries.event_type, PING_EVENT),
        or(
          notInArray(outboundWebhookDeliveries.event_type, [...eventsOf(webhook)]),
          ofWorkspace === undefined ? undefined : sql`COALESCE(${outboundWebhookDeliveries.run_id}, '') NOT IN ${ofWorkspace}`,
        ),
      ),
    )
    .run();
};

/**
 * Change a webhook. Its secret and what it was sent stay. Turned on again, it begins afresh: with the count of what
 * failed at nothing, and with what happens from now on, after what waited for it. Joins the caller's transaction.
 */
export const updateOutboundWebhook = (
  db: ControlPlaneSqlite,
  id: string,
  patch: OutboundWebhookUpdateInput,
  { allowPrivate, at }: { readonly allowPrivate: boolean; readonly at: string },
): Checked<OutboundWebhookView> => {
  const existing = findWebhook(db, id);
  if (!existing) return notFound(id);
  // A field whose name is not known is left out of what is read: said here, it does not pass for a change that was made.
  if (Object.values(patch).every((value) => value === undefined)) return refuse("bad_request", "Name at least one of name, url, events, workspaceId, workbenchUrl and enabled to change");
  const target = patch.url === undefined ? undefined : readWebhookAddress(patch.url, allowPrivate);
  if (typeof target === "string") return refuse("bad_request", target);
  const events = patch.events === undefined ? undefined : readEvents(patch.events);
  if (events !== undefined && typeof events !== "string") return events;
  const workbench = patch.workbenchUrl === undefined ? undefined : readWorkbenchUrl(patch.workbenchUrl);
  if (typeof workbench === "string") return refuse("bad_request", workbench);
  // Nor what happened while it was off.
  const turnedOn = patch.enabled === true && !existing.enabled;
  if (turnedOn) startAtNewest(db);
  const [row] = db
    .update(outboundWebhooks)
    .set({
      ...(patch.name === undefined ? {} : { name: patch.name.trim() }),
      ...(target === undefined ? {} : { url: target.url.href }),
      ...(events === undefined ? {} : { events_json: events }),
      ...(patch.workspaceId === undefined ? {} : { workspace_id: keptWorkspace(patch.workspaceId) }),
      ...(workbench === undefined ? {} : { workbench_url: workbench.kept }),
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(turnedOn ? { start_seq: newestSeq(db), failure_count: 0, last_status: null, last_error: null } : {}),
      updated_at: at,
    })
    .where(eq(outboundWebhooks.id, id))
    .returning()
    .all();
  if (!row) return notFound(id);
  if (patch.workspaceId !== undefined || patch.events !== undefined) dropUnwanted(db, row, at);
  return toView(db, row);
};

/** Give a webhook a new signing secret, which is told this once. What is sent from now on is signed with it. */
export const rotateOutboundWebhookSecret = (
  db: ControlPlaneSqlite,
  cipher: SecretsCipher,
  id: string,
  at: string,
): Checked<{ readonly webhook: OutboundWebhookView; readonly signingSecretOnce: string }> => {
  const secret = newSecret();
  const [row] = db
    .update(outboundWebhooks)
    .set({ encrypted_secret: cipher.encrypt(secret), secret_hint: cipher.maskKey(secret), updated_at: at })
    .where(eq(outboundWebhooks.id, id))
    .returning()
    .all();
  return row ? { webhook: toView(db, row), signingSecretOnce: secret } : notFound(id);
};

/** Delete a webhook and what it was sent. Answers whether there was one. Joins the caller's transaction. */
export const deleteOutboundWebhook = (db: ControlPlaneSqlite, id: string): boolean => {
  db.delete(outboundWebhookDeliveries).where(eq(outboundWebhookDeliveries.webhook_id, id)).run();
  return Number(db.delete(outboundWebhooks).where(eq(outboundWebhooks.id, id)).run().changes) > 0;
};

export const listOutboundWebhooks = (db: ControlPlaneSqlite): ReadonlyArray<OutboundWebhookView> =>
  db
    .select()
    .from(outboundWebhooks)
    .orderBy(asc(outboundWebhooks.created_at), asc(outboundWebhooks.id))
    .all()
    .map((row) => toView(db, row));

export const readOutboundWebhook = (db: ControlPlaneSqlite, id: string): Checked<OutboundWebhookView> => {
  const row = findWebhook(db, id);
  return row ? toView(db, row) : notFound(id);
};

/** What a webhook was sent or is to be sent, the newest first. */
export const listOutboundWebhookDeliveries = (db: ControlPlaneSqlite, id: string, limit: number): Checked<ReadonlyArray<OutboundWebhookDelivery>> => {
  if (!findWebhook(db, id)) return notFound(id);
  // Without what was sent, which may be long and is of no use in a list.
  const { body_json: _body, event_id: _event, event_seq: _seq, ...listed } = getTableColumns(outboundWebhookDeliveries);
  return db
    .select(listed)
    .from(outboundWebhookDeliveries)
    .where(eq(outboundWebhookDeliveries.webhook_id, id))
    .orderBy(desc(outboundWebhookDeliveries.event_seq), desc(outboundWebhookDeliveries.created_at), desc(outboundWebhookDeliveries.id))
    .limit(limit)
    .all()
    .map(toDelivery);
};

const CURSOR = "factory_events";
const eventSeq = sql`${factoryEvents}.rowid`.mapWith(Number);

/** Where the newest event is in the log. 0 for an empty log. */
const newestSeq = (db: ControlPlaneSqlite): number => db.select({ seq: sql`COALESCE(MAX(${factoryEvents}.rowid), 0)`.mapWith(Number) }).from(factoryEvents).get()?.seq ?? 0;

const readCursor = (db: ControlPlaneSqlite): number | undefined => db.select().from(outboundWebhookCursor).where(eq(outboundWebhookCursor.name, CURSOR)).get()?.event_seq;

const moveCursor = (db: ControlPlaneSqlite, seq: number): void => {
  db.insert(outboundWebhookCursor).values({ name: CURSOR, event_seq: seq }).onConflictDoUpdate({ target: outboundWebhookCursor.name, set: { event_seq: seq } }).run();
};

const anyEnabled = (db: ControlPlaneSqlite): boolean => db.select({ id: outboundWebhooks.id }).from(outboundWebhooks).where(eq(outboundWebhooks.enabled, true)).limit(1).get() !== undefined;

/**
 * Begin to read the log at its end, when nobody reads it now: while no webhook is on, the place in the log stays where
 * it was, and what happened since is news to nobody.
 */
const startAtNewest = (db: ControlPlaneSqlite): void => {
  if (!anyEnabled(db)) moveCursor(db, newestSeq(db));
};

/**
 * Leave out everything that the log holds by now: after the work of another control plane was brought in, whose events
 * are not news. Joins the caller's transaction.
 */
export const skipOutboundWebhookEvents = (db: ControlPlaneSqlite): void => {
  if (readCursor(db) !== undefined) moveCursor(db, newestSeq(db));
};

/** Whether the event log holds something that the webhooks have yet to be told of. Reads only. */
export const hasUnreadEvents = (db: ControlPlaneSqlite): boolean => anyEnabled(db) && readCursor(db) !== newestSeq(db);

const insertDelivery = (
  db: ControlPlaneSqlite,
  delivery: { readonly webhookId: string; readonly eventId: string; readonly eventSeq: number; readonly type: string; readonly runId: string | null; readonly createdAt: string; readonly data: OutboundWebhookBody["data"] },
  at: string,
): OutboundWebhookDeliveryRow | undefined => {
  const id = newHexId("owd", 16);
  const body: OutboundWebhookBody = { id, type: delivery.type, createdAt: delivery.createdAt, data: delivery.data };
  const [row] = db
    .insert(outboundWebhookDeliveries)
    .values({
      id,
      webhook_id: delivery.webhookId,
      event_id: delivery.eventId,
      event_seq: delivery.eventSeq,
      event_type: delivery.type,
      run_id: delivery.runId,
      body_json: JSON.stringify(body),
      status: "pending",
      next_attempt_at: at,
      created_at: at,
    })
    .onConflictDoNothing()
    .returning()
    .all();
  return row;
};

/** Ask for a delivery that tells of nothing, to see that the receiver is reached. Joins the caller's transaction. */
export const pingOutboundWebhook = (db: ControlPlaneSqlite, id: string, at: string): Checked<OutboundWebhookDelivery> => {
  const webhook = findWebhook(db, id);
  if (!webhook) return notFound(id);
  if (!webhook.enabled) return refuse("conflict", `Outbound webhook "${id}" is turned off, so nothing is sent to it. Turn it on first`);
  const row = insertDelivery(
    db,
    { webhookId: id, eventId: `ping_${crypto.randomUUID()}`, eventSeq: newestSeq(db), type: PING_EVENT, runId: null, createdAt: at, data: { webhookId: id, name: webhook.name } },
    at,
  );
  return row ? toDelivery(row) : refuse("db_error", "The ping was not kept");
};

/** The run statuses that a webhook is told of, and as which event. */
const eventOfStatus = (toStatus: Schema.Json | undefined): OutboundWebhookEvent | undefined => {
  if (toStatus === "waiting-human-review") return "run.waiting_for_review";
  if (toStatus === "passed") return "run.completed";
  return toStatus === "failed" || toStatus === "rejected" || toStatus === "cancelled" || toStatus === "terminated" || toStatus === "timed_out" ? "run.failed" : undefined;
};

/** The types of the events that a run changes its status with. */
const STATUS_EVENT_TYPES = ["run_transitioned", "run_passed", "run_failed", "run_dead_lettered", "run_rejected", "run_cancelled", "run_terminated", "run_timed_out"];

const textOf = (value: Schema.Json | undefined): string | null => (typeof value === "string" && value !== "" ? value : null);

/** The page of a review in the workbench. Its routes are the workbench's own, and this is the one of a run's review. */
const reviewAddress = (workbenchUrl: string | null, runId: string, review: string): string =>
  `${workbenchUrl ?? ""}/annotate/${encodeURIComponent(runId)}?entry=${encodeURIComponent(review)}`;

type LifecycleEvent = typeof factoryEvents.$inferSelect & { readonly seq: number };

/** Why a person rejected the work of a run: what they wrote, or at least who it was. The review was decided as the run ended, at the same instant. */
const rejectionOf = (db: ControlPlaneSqlite, runId: string, at: string): string | null => {
  const decided = db
    .select({ note: approvalGates.note, reviewer: approvalGates.reviewer })
    .from(approvalGates)
    .where(and(eq(approvalGates.run_id, runId), eq(approvalGates.resolved_at, at), eq(approvalGates.decision, "rejected")))
    .limit(1)
    .get();
  if (!decided) return null;
  return decided.note?.trim() || (decided.reviewer ? `Rejected by ${decided.reviewer}` : null);
};

/** What an event says of its run to one webhook, or undefined when the run is gone. */
const dataOf = (db: ControlPlaneSqlite, event: LifecycleEvent, type: OutboundWebhookEvent, runId: string) => {
  const run = db
    .select({
      factoryId: factoryRuns.factory_id,
      workspaceId: factoryRuns.workspace_id,
      title: factoryRuns.title,
      costMillicents: factoryRuns.cost_millicents,
      createdAt: factoryRuns.created_at,
      currentStage: factoryRuns.current_stage,
      lastError: factoryRuns.last_error,
    })
    .from(factoryRuns)
    .where(eq(factoryRuns.id, runId))
    .get();
  if (!run) return undefined;
  const payload = parseJsonObject(event.payload_json);
  const about = { runId, factoryId: run.factoryId, workspaceId: run.workspaceId, title: clip(run.title, TITLE_MAX) };
  if (type === "run.waiting_for_review") {
    // The gate that was opened as the run was put down: with it, in the same transaction, so at the same instant. The
    // first is the one that the run was put down for. A gate that is spent by now still names the review.
    const gate = db
      .select({ id: approvalGates.id, review: approvalGates.gate_id })
      .from(approvalGates)
      .where(and(eq(approvalGates.run_id, runId), eq(approvalGates.created_at, event.occurred_at), eq(approvalGates.mode, "needs_human_approve")))
      .orderBy(sql`${approvalGates}.rowid`)
      .limit(1)
      .get();
    const reviewName = gate?.review ?? run.currentStage;
    return { workspaceId: run.workspaceId, data: (workbenchUrl: string | null) => ({ ...about, approvalId: gate?.id ?? null, reviewName, reviewUrl: reviewAddress(workbenchUrl, runId, reviewName) }) };
  }
  const ended = {
    costUsd: run.costMillicents / 100_000,
    durationMs: Math.max(0, Date.parse(event.occurred_at) - Date.parse(run.createdAt)) || 0,
  };
  const status = textOf(payload["toStatus"]) ?? "";
  if (type === "run.completed") return { workspaceId: run.workspaceId, data: () => ({ ...about, status, ...ended }) };
  const error = textOf(payload["errorMessage"]) ?? textOf(payload["reason"]) ?? (status === "rejected" ? rejectionOf(db, runId, event.occurred_at) : null) ?? run.lastError;
  return {
    workspaceId: run.workspaceId,
    data: () => ({ ...about, status, error: clipped(error, REASON_MAX), errorSignature: clipped(textOf(payload["errorSignature"]), TITLE_MAX), ...ended }),
  };
};

/** The events after this place in the log with which a run changed its status, in the order of the log, as many as one pass takes. */
export const unreadStatusEvents = (db: ControlPlaneSqlite, cursor: number) =>
  db
    .select({ ...eventColumns, seq: eventSeq })
    .from(factoryEvents)
    // By their place in the log, from where it was read to: the plus keeps the index of the types out of it, which would
    // find every event of these types that there ever was, and sort them, to take the few that are new.
    .where(and(gt(eventSeq, cursor), inArray(sql`+${factoryEvents.event_type}`, STATUS_EVENT_TYPES)))
    .orderBy(asc(eventSeq))
    .limit(EVENTS_PER_PASS);

/**
 * Read what is new in the event log and make a delivery for each webhook that wants to hear of it. In the caller's
 * transaction, with the place in the log: so an event is told of once. Answers how many deliveries were made.
 */
export const enqueueOutboundDeliveries = (db: ControlPlaneSqlite, now: Date): number => {
  // While no webhook is on nothing is read, and nothing written: turning one on begins at the end of the log.
  const webhooks = db.select().from(outboundWebhooks).where(eq(outboundWebhooks.enabled, true)).all();
  if (webhooks.length === 0) return 0;
  const newest = newestSeq(db);
  const cursor = readCursor(db) ?? newest;
  if (cursor >= newest) {
    // A log that was put back from a copy has fewer events than were read: it is read from its end, by every webhook.
    if (cursor > newest || readCursor(db) === undefined) moveCursor(db, newest);
    if (cursor > newest) db.update(outboundWebhooks).set({ start_seq: newest }).where(gt(outboundWebhooks.start_seq, newest)).run();
    return 0;
  }
  const events = unreadStatusEvents(db, cursor).all();
  const at = now.toISOString();
  const oldest = new Date(now.getTime() - MAX_EVENT_AGE_MS).toISOString();
  const asked = webhooks.map((webhook) => ({ webhook, events: eventsOf(webhook) }));
  let made = 0;
  let readTo: number | undefined;
  for (const event of events) {
    // Between two events, so that each is told to every webhook or to none yet.
    if (made >= DELIVERIES_PER_PASS) break;
    readTo = event.seq;
    const type = eventOfStatus(parseJsonObject(event.payload_json)["toStatus"]);
    if (type === undefined || event.run_id === null || event.occurred_at < oldest) continue;
    const wanting = asked.flatMap(({ webhook, events: wanted }) => (wanted.includes(type) ? [webhook] : []));
    const told = wanting.length === 0 ? undefined : dataOf(db, event, type, event.run_id);
    if (told === undefined) continue;
    for (const webhook of wanting) {
      // A webhook of one workspace hears nothing of another, nor of a run that belongs to none. And none hears of what
      // happened before it was made or turned on, though the log was read no further than that for the others.
      if ((webhook.workspace_id !== null && webhook.workspace_id !== told.workspaceId) || event.seq <= webhook.start_seq) continue;
      const delivery = { webhookId: webhook.id, eventId: event.event_id, eventSeq: event.seq, type, runId: event.run_id, createdAt: event.occurred_at, data: told.data(webhook.workbench_url) };
      if (insertDelivery(db, delivery, at)) made += 1;
    }
  }
  // Every event that was found, and fewer than a pass takes: everything up to the newest was looked at, of whatever type.
  const isAllRead = readTo === events.at(-1)?.seq && events.length < EVENTS_PER_PASS;
  moveCursor(db, isAllRead ? newest : (readTo ?? newest));
  return made;
};

/**
 * Make the deliveries of everything that is new in the event log, however much that is. For the moment before the work
 * of another control plane is brought in: what comes after is passed over, so what is here must all be read first.
 * Joins the caller's transaction.
 */
export const enqueueEveryOutboundDelivery = (db: ControlPlaneSqlite, now: Date): number => {
  let made = 0;
  while (hasUnreadEvents(db)) made += enqueueOutboundDeliveries(db, now);
  return made;
};

const eventColumns = {
  event_id: factoryEvents.event_id,
  schema_version: factoryEvents.schema_version,
  event_type: factoryEvents.event_type,
  occurred_at: factoryEvents.occurred_at,
  source: factoryEvents.source,
  actor: factoryEvents.actor,
  trace_id: factoryEvents.trace_id,
  run_id: factoryEvents.run_id,
  factory_id: factoryEvents.factory_id,
  queue_id: factoryEvents.queue_id,
  stage_id: factoryEvents.stage_id,
  worker_id: factoryEvents.worker_id,
  session_id: factoryEvents.session_id,
  payload_json: factoryEvents.payload_json,
};

/** A delivery that is to be sent now, with where and how it is signed. */
export interface DueDelivery {
  readonly id: string;
  readonly webhookId: string;
  readonly url: string;
  readonly secret: string | null;
  readonly eventType: string;
  readonly body: string;
  readonly attempts: number;
}

/** The first delivery that waits of a webhook, if it is due at `at`: the ones after it wait for it. */
export const nextDueDelivery = (db: ControlPlaneSqlite, cipher: SecretsCipher, webhookId: string, at: string): DueDelivery | undefined => {
  const webhook = findWebhook(db, webhookId);
  if (!webhook?.enabled) return undefined;
  const head = db
    .select()
    .from(outboundWebhookDeliveries)
    .where(and(eq(outboundWebhookDeliveries.webhook_id, webhookId), eq(outboundWebhookDeliveries.status, "pending")))
    .orderBy(asc(outboundWebhookDeliveries.event_seq), asc(outboundWebhookDeliveries.created_at), asc(outboundWebhookDeliveries.id))
    .limit(1)
    .get();
  if (!head || (head.next_attempt_at !== null && head.next_attempt_at > at)) return undefined;
  return { id: head.id, webhookId, url: webhook.url, secret: cipher.decrypt(webhook.encrypted_secret), eventType: head.event_type, body: head.body_json, attempts: head.attempts };
};

/** The webhooks that are on and have something waiting. */
export const webhooksWithPending = (db: ControlPlaneSqlite): ReadonlyArray<string> =>
  // Asked every few seconds: for each webhook whether one waits, and not every one that waits, of which there may be many.
  db
    .select({ id: outboundWebhooks.id })
    .from(outboundWebhooks)
    .where(
      and(
        eq(outboundWebhooks.enabled, true),
        exists(
          db
            .select({ id: outboundWebhookDeliveries.id })
            .from(outboundWebhookDeliveries)
            .where(and(eq(outboundWebhookDeliveries.webhook_id, sql`${sql.raw("outbound_webhooks.id")}`), eq(outboundWebhookDeliveries.status, "pending"))),
        ),
      ),
    )
    .all()
    .map(({ id }) => id);

/** How a try to send a delivery ended. */
export type DeliveryOutcome =
  | { readonly ok: true; readonly status: number }
  /** `retry` is false when another try cannot help: the receiver refused it, or its address may not be called. */
  | { readonly ok: false; readonly status?: number | undefined; readonly error: string; readonly retry: boolean };

/** A webhook that was turned off because nothing gets through to it, for whoever tells people of that. */
export interface WebhookTurnedOff {
  readonly webhookId: string;
  readonly name: string;
  /** Why, in a sentence or two. */
  readonly detail: string;
}

const turnOff = (db: ControlPlaneSqlite, webhook: OutboundWebhookRow, why: string, at: string): WebhookTurnedOff => {
  db.update(outboundWebhooks)
    .set({ enabled: false, last_status: "failed", last_error: `Turned off: ${why}`.slice(0, ERROR_MAX), last_attempt_at: at, updated_at: at })
    .where(eq(outboundWebhooks.id, webhook.id))
    .run();
  return { webhookId: webhook.id, name: webhook.name, detail: `${why}. What waits for it is kept. Turn it on again once that is put right: pnpm factorify outbound-webhooks update ${webhook.id} --enabled true` };
};

/**
 * Turn a webhook off whose deliveries cannot be sent at all, such as one whose secret cannot be read any more. What
 * waits for it is kept, where giving each delivery up would lose them without a word. Answers what to tell people, or
 * undefined when it was off already. Joins the caller's transaction.
 */
export const turnOffOutboundWebhook = (db: ControlPlaneSqlite, webhookId: string, why: string, at: string): WebhookTurnedOff | undefined => {
  const webhook = findWebhook(db, webhookId);
  return webhook?.enabled ? turnOff(db, webhook, why, at) : undefined;
};

/** How keeping a try ended: whether the delivery is over, and whether its webhook was turned off by it. */
export interface DeliveryRecorded {
  readonly over: boolean;
  readonly turnedOff: WebhookTurnedOff | undefined;
}

/**
 * Keep how a try ended, on the delivery and on its webhook. One that failed is tried again later, each time after a
 * longer wait, and given up after the last (INV-DISPATCH-125). A webhook that a delivery was given up for though another
 * try could have helped, or that as many tries in a row failed for as it is given, is turned off (INV-DISPATCH-126).
 * Joins the caller's transaction.
 */
export const recordDeliveryAttempt = (db: ControlPlaneSqlite, deliveryId: string, outcome: DeliveryOutcome, now: Date): DeliveryRecorded => {
  const at = now.toISOString();
  const delivery = db.select().from(outboundWebhookDeliveries).where(eq(outboundWebhookDeliveries.id, deliveryId)).get();
  // Deleted with its webhook while it was on its way, or finished by another try.
  if (!delivery || delivery.status !== "pending") return { over: true, turnedOff: undefined };
  const attempts = delivery.attempts + 1;
  const error = outcome.ok ? null : outcome.error.slice(0, ERROR_MAX);
  const wait = outcome.ok || !outcome.retry ? undefined : RETRY_DELAYS_SEC[attempts - 1];
  const over = wait === undefined;
  db.update(outboundWebhookDeliveries)
    .set({
      attempts,
      status: outcome.ok ? "delivered" : over ? "failed" : "pending",
      next_attempt_at: over ? null : new Date(now.getTime() + wait * 1000).toISOString(),
      response_status: outcome.status ?? null,
      last_error: error,
      finished_at: over ? at : null,
    })
    .where(eq(outboundWebhookDeliveries.id, deliveryId))
    .run();
  const webhook = findWebhook(db, delivery.webhook_id);
  if (!webhook) return { over, turnedOff: undefined };
  if (outcome.ok) {
    db.update(outboundWebhooks).set({ failure_count: 0, last_status: "delivered", last_error: null, last_attempt_at: at, last_success_at: at }).where(eq(outboundWebhooks.id, webhook.id)).run();
    return { over, turnedOff: undefined };
  }
  const failures = webhook.failure_count + 1;
  db.update(outboundWebhooks).set({ failure_count: failures, last_status: "failed", last_error: error, last_attempt_at: at }).where(eq(outboundWebhooks.id, webhook.id)).run();
  // Given up though another try could have helped: the receiver has not answered for a day. Or refused so often in a
  // row that nobody can be listening. Either way it is turned off, so that what waits behind is kept for when it
  // answers again, and neither tried for a day each nor given up one after the other without a word.
  const why =
    outcome.retry && over
      ? `${attempts} tries of one delivery failed (${error})`
      : failures >= MAX_CONSECUTIVE_FAILURES
        ? `${failures} tries in a row failed (${error})`
        : undefined;
  return { over, turnedOff: why === undefined || !webhook.enabled ? undefined : turnOff(db, webhook, why, at) };
};

/** How long a delivery that is over is kept to be looked at. */
export const DELIVERY_LOG_DAYS = 30;

/**
 * Remove the deliveries that are older than they are kept: those that are over, and those that still wait, which belong
 * to a webhook that has been off or unreachable for that long. Answers how many. Joins the caller's transaction.
 */
export const pruneOutboundDeliveries = (db: ControlPlaneSqlite, now: Date): number =>
  Number(db.delete(outboundWebhookDeliveries).where(lt(outboundWebhookDeliveries.created_at, new Date(now.getTime() - DELIVERY_LOG_DAYS * DAY_MS).toISOString())).run().changes);

/** How many deliveries of a webhook are listed at most. */
export const MAX_DELIVERIES_LISTED = 200;

/** The outbound webhooks on the control-plane database. `allowPrivate` is whether an address may lead to a private network. */
export const makeOutboundWebhooks = (db: ControlPlaneSqlite, cipher: SecretsCipher, { allowPrivate }: { readonly allowPrivate: boolean }) => ({
  allowPrivate,
  list: () => attempt("all", () => listOutboundWebhooks(db)),
  read: (id: string) => inTransaction(db, (tx) => readOutboundWebhook(tx, id), "deferred"),
  create: (input: OutboundWebhookCreateInput, at: string) => inTransaction(db, (tx) => createOutboundWebhook(tx, cipher, input, { allowPrivate, at })),
  update: (id: string, patch: OutboundWebhookUpdateInput, at: string) => inTransaction(db, (tx) => updateOutboundWebhook(tx, id, patch, { allowPrivate, at })),
  rotateSecret: (id: string, at: string) => inTransaction(db, (tx) => rotateOutboundWebhookSecret(tx, cipher, id, at)),
  remove: (id: string) => inTransaction(db, (tx) => deleteOutboundWebhook(tx, id)),
  deliveries: (id: string, limit: number) => inTransaction(db, (tx) => listOutboundWebhookDeliveries(tx, id, Math.min(limit, MAX_DELIVERIES_LISTED)), "deferred"),
  ping: (id: string, at: string) => inTransaction(db, (tx) => pingOutboundWebhook(tx, id, at)),
  /** Make the deliveries of what is new in the event log, and answer the webhooks that have something waiting. */
  enqueue: (now: Date): Effect.Effect<ReadonlyArray<string>, ControlPlaneError> =>
    // Asked every few seconds, so it writes only when there is something to write.
    attempt("get", () => hasUnreadEvents(db)).pipe(
      Effect.flatMap((unread) =>
        unread
          ? inTransaction(db, (tx) => {
              enqueueOutboundDeliveries(tx, now);
              return webhooksWithPending(tx);
            })
          : attempt("all", () => webhooksWithPending(db)),
      ),
    ),
  nextDue: (webhookId: string, at: string) => attempt("get", () => nextDueDelivery(db, cipher, webhookId, at)),
  record: (deliveryId: string, outcome: DeliveryOutcome, now: Date) => inTransaction(db, (tx) => recordDeliveryAttempt(tx, deliveryId, outcome, now)),
  turnOff: (webhookId: string, why: string, at: string) => inTransaction(db, (tx) => turnOffOutboundWebhook(tx, webhookId, why, at)),
  prune: (now: Date) => inTransaction(db, (tx) => pruneOutboundDeliveries(tx, now)),
});
export type OutboundWebhooks = ReturnType<typeof makeOutboundWebhooks>;
