/**
 * Tells the outbound webhooks of what runs did. Every few seconds the event log is read for what is new, and each
 * webhook that has something waiting gets a lane of its own, in which its deliveries are sent one after the other. A
 * receiver that hangs or is gone holds up its own lane and nothing else: not the other webhooks, not the reading of the
 * log, and never a run or a worker, since nothing here is waited for by them (INV-DISPATCH-125).
 */
import { Cause, Clock, Effect, FiberMap, Schedule } from "effect";
import { DELIVERY_HEADER, type DeliveryOutcome, type DueDelivery, EVENT_HEADER, SIGNATURE_HEADER, signDelivery, type WebhookTurnedOff } from "@domains/audit";
import type { ControlPlaneDeps } from "../platform/use-case";
import type { WebhookRequest } from "../platform/webhook-sender";
import { notify, type NotifyDeps } from "./notify";

type DeliveryDeps = Pick<ControlPlaneDeps, "outboundWebhooks" | "webhookSender"> & NotifyDeps;

/** How many deliveries a lane sends before it gives way, so that one busy webhook is looked at afresh now and then. */
const LANE_BATCH = 50;

/** The headers of a delivery. It is signed with the time of this try, so that a receiver can refuse an old one. */
const headersOf = (due: DueDelivery, secret: string, at: Date): Record<string, string> => ({
  "Content-Type": "application/json",
  "User-Agent": "Factorify-Webhooks/1",
  [EVENT_HEADER]: due.eventType,
  [DELIVERY_HEADER]: due.id,
  [SIGNATURE_HEADER]: signDelivery(secret, due.body, at),
});

const UNREADABLE_SECRET = "Its signing secret cannot be read with the key that this control plane has now. Give the webhook a new secret";

/** Tell people that a webhook was turned off, as they are told of everything that waits for them (INV-DISPATCH-126). */
const tellTurnedOff = (deps: DeliveryDeps, { webhookId, name, detail }: WebhookTurnedOff) =>
  notify(deps, {
    kind: "outbound_webhook_off",
    title: `Outbound webhook "${name}" was turned off`,
    detail,
    needsYou: true,
    once: { key: `outbound-webhook-off:${webhookId}`, minutes: 60 },
  });

/**
 * One try. A sender that breaks, which none should, counts as a try that failed: left as it is, the same delivery
 * would be sent every few seconds for good, and nothing behind it ever.
 */
const send = (deps: DeliveryDeps, request: WebhookRequest): Effect.Effect<DeliveryOutcome> =>
  deps.webhookSender.send(request).pipe(Effect.catchDefect(() => Effect.succeed<DeliveryOutcome>({ ok: false, error: "The delivery could not be sent, by a fault of the control plane", retry: true })));

/** Send what waits for one webhook and is due, in order, until one does not get through. */
export const deliverLane = (deps: DeliveryDeps, webhookId: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let sent = 0; sent < LANE_BATCH; sent += 1) {
      const at = new Date(yield* Clock.currentTimeMillis);
      const due = yield* deps.outboundWebhooks.nextDue(webhookId, at.toISOString());
      if (due === undefined) return;
      if (due.secret === null) {
        // Nothing can be signed, so nothing is sent, and nothing given up: it all waits for a secret that can be read.
        const off = yield* deps.outboundWebhooks.turnOff(webhookId, UNREADABLE_SECRET, at.toISOString());
        if (off !== undefined) yield* tellTurnedOff(deps, off);
        return;
      }
      const outcome = yield* send(deps, { url: due.url, body: due.body, headers: headersOf(due, due.secret, at) });
      const { turnedOff } = yield* deps.outboundWebhooks.record(due.id, outcome, new Date(yield* Clock.currentTimeMillis));
      if (turnedOff !== undefined) yield* tellTurnedOff(deps, turnedOff);
      // What comes after it waits until it got through, or was given up.
      if (!outcome.ok && outcome.retry) return;
    }
  }).pipe(Effect.catchCause((cause) => Effect.logWarning(`Deliveries of outbound webhook "${webhookId}" failed`, Cause.pretty(cause))));

/** One pass: read what is new in the event log, then send what is due of every webhook and wait for all of it. */
export const deliverOutboundWebhooks = (deps: DeliveryDeps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const lanes = yield* deps.outboundWebhooks.enqueue(new Date(yield* Clock.currentTimeMillis));
    yield* Effect.forEach(lanes, (webhookId) => deliverLane(deps, webhookId), { concurrency: "unbounded", discard: true });
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Outbound webhooks could not be told", Cause.pretty(cause))));

/** How often the event log is read for what is new. */
const DELIVERY_INTERVAL = "2 seconds";

/**
 * Tell the outbound webhooks for as long as it runs. A lane that is still sending when the next pass comes is left to
 * it, so a pass never waits for a receiver.
 */
export const runOutboundWebhookDelivery = (deps: DeliveryDeps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const lanes = yield* FiberMap.make<string>();
    const pass = Effect.gen(function* () {
      const waiting = yield* deps.outboundWebhooks.enqueue(new Date(yield* Clock.currentTimeMillis));
      for (const webhookId of waiting) yield* FiberMap.run(lanes, webhookId, deliverLane(deps, webhookId), { onlyIfMissing: true });
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("Outbound webhooks could not be told", Cause.pretty(cause))));
    yield* Effect.repeat(pass, Schedule.spaced(DELIVERY_INTERVAL));
  }).pipe(Effect.scoped);

/** Remove the deliveries that are older than they are kept. */
export const pruneOutboundWebhookDeliveries = (deps: Pick<ControlPlaneDeps, "outboundWebhooks">, now: Date) => Effect.asVoid(deps.outboundWebhooks.prune(now));
