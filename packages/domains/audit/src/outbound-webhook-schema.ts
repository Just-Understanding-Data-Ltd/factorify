/**
 * What an outbound webhook is set up with, what it is sent and how sending went: effect only, so that a client can check
 * what it sends and read what it gets, and a receiver can read a delivery.
 */
import { Schema } from "effect";
import { WORKSPACE_ID_HAS, WorkspaceIdSchema } from "@factorify/sdk/protocol";

/** What a webhook can be told of. A ping is sent only when somebody asks for one. */
export const OUTBOUND_WEBHOOK_EVENTS = ["run.waiting_for_review", "run.completed", "run.failed"] as const;
export const OutboundWebhookEventSchema = Schema.Literals(OUTBOUND_WEBHOOK_EVENTS);
export type OutboundWebhookEvent = (typeof OUTBOUND_WEBHOOK_EVENTS)[number];

/** The event of a delivery that somebody asked for, to see that the receiver is reached. */
export const PING_EVENT = "webhook.ping";

/** The header that carries the signature of a delivery: `t=<seconds since 1970>,v1=<HMAC-SHA256 of "<t>.<body>", in hex>`. */
export const SIGNATURE_HEADER = "X-Factorify-Signature";
/** The headers that name the event and the delivery. The delivery's id stays the same over every try. */
export const EVENT_HEADER = "X-Factorify-Event";
export const DELIVERY_HEADER = "X-Factorify-Delivery";

/** What the workspace of a webhook is written as when it is told of every run. */
export const EVERY_WORKSPACE = "*";

const NAME_MAX = 120;
const URL_MAX = 2048;

// The spaces around a name are not kept, so one of spaces alone is none.
const Name = Schema.String.pipe(
  Schema.check(Schema.makeFilter((text) => (text.trim().length >= 1 && text.trim().length <= NAME_MAX) || `Expected a name of 1 to ${NAME_MAX} characters`)),
);
const NAME = "What people call it, as in the alert that says it was turned off.";
const Address = Schema.String.pipe(Schema.check(Schema.isBetweenLength(1, URL_MAX, { message: `Expected an address of 1 to ${URL_MAX} characters` })));
const Events = Schema.Array(OutboundWebhookEventSchema);
const EVENTS = `The events to be told of: ${OUTBOUND_WEBHOOK_EVENTS.join(", ")}. At least one.`;
const isWorkspace = Schema.is(WorkspaceIdSchema);
// The description is on the key, where every surface reads it: one inside an optional field is lost.
const Workspace = (description: string) =>
  Schema.optional(
    Schema.String.pipe(
      Schema.check(Schema.makeFilter((text) => text === EVERY_WORKSPACE || isWorkspace(text) || `Expected "${EVERY_WORKSPACE}" for every workspace, or the id of one, which has ${WORKSPACE_ID_HAS}`)),
    ),
  ).annotate({ description });
const WorkbenchUrl = Schema.optional(Schema.NullOr(Schema.String)).annotate({
  description: "Where people reach the workbench, such as https://factory.example.com. `reviewUrl` of a delivery begins with it. Without one, or with null, it is a path.",
});

export const OutboundWebhookCreateInputSchema = Schema.Struct({
  name: Name.annotate({ description: NAME }),
  url: Address.annotate({
    description:
      "Where deliveries are sent: an http or https address without a user name or a password in it. One that leads to this machine or a private network is refused unless the control plane was started with FACTORIFY_WEBHOOK_PRIVATE_ADDRESSES=1.",
  }),
  events: Events.annotate({ description: EVENTS }),
  workspaceId: Workspace(`Only the runs of this workspace are told of. "${EVERY_WORKSPACE}", or nothing, tells of every run, of a workspace or of none.`),
  workbenchUrl: WorkbenchUrl,
  enabled: Schema.optional(Schema.Boolean).annotate({ description: "False makes it turned off: nothing is sent, and nothing kept to send, until it is turned on. True when left out." }),
});
export type OutboundWebhookCreateInput = typeof OutboundWebhookCreateInputSchema.Type;

export const OutboundWebhookUpdateInputSchema = Schema.Struct({
  name: Schema.optional(Name).annotate({ description: NAME }),
  url: Schema.optional(Address).annotate({ description: "Where deliveries are sent from now on, also those that wait. It is checked as when the webhook was made." }),
  events: Schema.optional(Events).annotate({ description: `${EVENTS} A delivery that waits for an event which is no longer among them is given up.` }),
  workspaceId: Workspace(`Only the runs of this workspace are told of from now on, or "${EVERY_WORKSPACE}" for every run. A delivery that waits for a run of another workspace is given up.`),
  workbenchUrl: WorkbenchUrl,
  enabled: Schema.optional(Schema.Boolean).annotate({
    description: "False sends nothing and keeps nothing new to send. True sends what waited, in order, and counts what failed from nothing again.",
  }),
});
export type OutboundWebhookUpdateInput = typeof OutboundWebhookUpdateInputSchema.Type;

/** A webhook as operators see it: the signing secret appears only as a hint. */
export const OutboundWebhookViewSchema = Schema.Struct({
  id: Schema.String.annotate({ description: "What every other operation names it by." }),
  name: Schema.String,
  url: Schema.String.annotate({ description: "Where its deliveries are sent." }),
  workspaceId: Schema.String.annotate({ description: `The workspace whose runs it is told of, or "${EVERY_WORKSPACE}" for every run.` }),
  events: Schema.Array(Schema.String).annotate({ description: `What it is told of: ${OUTBOUND_WEBHOOK_EVENTS.join(", ")}.` }),
  secretHint: Schema.String.annotate({ description: "The start and the end of the signing secret. The secret itself is told once, when it is made." }),
  workbenchUrl: Schema.NullOr(Schema.String).annotate({ description: "What `reviewUrl` of a delivery begins with. Null when that is a path." }),
  enabled: Schema.Boolean.annotate({ description: "False when it was turned off, by a person or because its deliveries kept failing: `lastError` then says why. Nothing is sent meanwhile." }),
  failureCount: Schema.Finite.annotate({ description: "How many tries in a row did not get through. 0 once one does." }),
  lastStatus: Schema.NullOr(Schema.String).annotate({ description: "How the last try ended: `delivered` or `failed`. Null before the first." }),
  lastError: Schema.NullOr(Schema.String).annotate({ description: "Why the last try that failed did. Null once one gets through." }),
  lastAttemptAt: Schema.NullOr(Schema.String).annotate({ description: "When a delivery was last tried. Null before the first." }),
  lastSuccessAt: Schema.NullOr(Schema.String).annotate({ description: "When one last got through. Null before the first." }),
  pendingDeliveries: Schema.Finite.annotate({ description: "How many deliveries wait to be sent, or to be tried again." }),
  createdAt: Schema.String,
  updatedAt: Schema.String,
}).annotate({ identifier: "OutboundWebhook" });
export type OutboundWebhookView = typeof OutboundWebhookViewSchema.Type;

/** A delivery as it is kept, without what was sent. */
export const OutboundWebhookDeliverySchema = Schema.Struct({
  id: Schema.String.annotate({ description: "The `id` of its body and its `X-Factorify-Delivery` header, the same over every try." }),
  webhookId: Schema.String,
  eventType: Schema.String.annotate({ description: `What it tells of: one of the webhook's events, or \`${PING_EVENT}\` for one that was asked for.` }),
  runId: Schema.NullOr(Schema.String).annotate({ description: "The run that it tells of. Null for a ping." }),
  status: Schema.String.annotate({ description: "`pending` until it got through (`delivered`) or was given up (`failed`)." }),
  attempts: Schema.Int.annotate({ description: "How often it was tried." }),
  nextAttemptAt: Schema.NullOr(Schema.String).annotate({ description: "When it is tried next. Those of one webhook are sent in order, so it also waits for the ones before it." }),
  responseStatus: Schema.NullOr(Schema.Finite).annotate({ description: "The HTTP status of the receiver's last answer. Null when it did not answer." }),
  lastError: Schema.NullOr(Schema.String).annotate({ description: "Why the last try failed, or why it was given up. Null when none failed." }),
  createdAt: Schema.String.annotate({ description: "When what it tells of happened." }),
  finishedAt: Schema.NullOr(Schema.String).annotate({ description: "When it got through or was given up. Null while it waits." }),
}).annotate({ identifier: "OutboundWebhookDelivery" });
export type OutboundWebhookDelivery = typeof OutboundWebhookDeliverySchema.Type;

const RunFields = {
  runId: Schema.String,
  factoryId: Schema.String,
  workspaceId: Schema.NullOr(Schema.String).annotate({ description: "Null for a run that belongs to no workspace." }),
  title: Schema.String,
};

/** What each event says of its run, in `data` of a delivery. */
export const OutboundWebhookDataSchemas = {
  "run.waiting_for_review": Schema.Struct({
    ...RunFields,
    approvalId: Schema.NullOr(Schema.String).annotate({ description: "What approvals.resolve takes to answer the review. Null when the review was answered before this was written." }),
    reviewName: Schema.String.annotate({ description: "The name of the review in the run's workflow." }),
    reviewUrl: Schema.String.annotate({ description: "The page of the review in the workbench: an address when the webhook has `workbenchUrl`, else a path." }),
  }),
  "run.completed": Schema.Struct({
    ...RunFields,
    status: Schema.String.annotate({ description: "`passed`." }),
    costUsd: Schema.Finite.annotate({ description: "What was paid for the run, in dollars, without the runs that it started." }),
    durationMs: Schema.Finite.annotate({ description: "From when the run was created until it ended." }),
  }),
  "run.failed": Schema.Struct({
    ...RunFields,
    status: Schema.String.annotate({ description: "How it ended without passing: `failed`, `rejected`, `cancelled`, `terminated` or `timed_out`." }),
    error: Schema.NullOr(Schema.String).annotate({ description: "Why, in words." }),
    errorSignature: Schema.NullOr(Schema.String).annotate({ description: "Why, as a name that a program can go by, such as `workspace_budget_exceeded`. Null when it has none." }),
    costUsd: Schema.Finite,
    durationMs: Schema.Finite,
  }),
} as const;

/** The body of a delivery. `id` stays the same over every try, so a receiver can tell a repeat. */
export const OutboundWebhookBodySchema = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  createdAt: Schema.String.annotate({ description: "When what it tells of happened." }),
  data: Schema.Record(Schema.String, Schema.Json),
});
export type OutboundWebhookBody = typeof OutboundWebhookBodySchema.Type;
