import { Audit } from "@tx-agent-kit/audit";
import { Campaigns, Email } from "@tx-agent-kit/email";
import { FeatureBoard } from "@tx-agent-kit/feature-board";
import { Organizations } from "@tx-agent-kit/organization";
import { Outbox } from "@tx-agent-kit/outbox";
import { failure, type EdgeEnv } from "@tx-agent-kit/runtime";
import { Effect, Layer } from "effect";
import { inControl, inTenant } from "./context";

export const supportedEvents = new Set([
  "feature.created",
  "feature.status_changed",
  "organization.created",
  "organization.deleted",
  "team.deleted",
  "billing.credits_purchased",
  "billing.credits_recharged",
  "billing.credits_refunded",
  "billing.credits_low_balance",
  "billing.usage_cap_warning",
  "billing.usage_cap_exceeded",
  "billing.payment_failed",
  "billing.dispute_created",
  "billing.dispute_resolved",
  "billing.subscription_cancelled",
  "billing.recharge_requires_action",
  "billing.welcome_credit_granted",
  "lifecycle.signed_up",
  "lifecycle.trial_started",
  "lifecycle.churned",
]);

export function loadDomainEvent(
  env: EdgeEnv,
  tenantId: string,
  eventId: string,
) {
  return Effect.gen(function* () {
    const [event] = yield* inTenant(
      env,
      tenantId,
      Effect.flatMap(Outbox, (s) => s.get(eventId)),
      Outbox.Live,
    );
    if (!event || !supportedEvents.has(event.type))
      return yield* failure("invalid", "Missing or unsupported domain event");
    return {
      id: event.id,
      traceContext: event.traceContext,
      type: event.type,
      featureId:
        typeof event.payload.featureId === "string"
          ? event.payload.featureId
          : null,
    };
  });
}

export function eventRecipients(
  env: EdgeEnv,
  tenantId: string,
  event: {
    type: string;
    featureId: string | null;
  },
) {
  return Effect.gen(function* () {
    const memberRows = yield* inControl(
      env,
      Organizations.use((s) => s.listMembersWithUsers(tenantId, 100)),
      Organizations.Live,
    );
    const members = memberRows.map((m) => ({ id: m.userId, email: m.email }));
    if (event.type !== "feature.status_changed") return members;
    if (!event.featureId)
      return yield* failure("invalid", "Invalid feature status event");
    const featureId = event.featureId;
    const voters = yield* inTenant(
      env,
      tenantId,
      FeatureBoard.use((s) => s.voters(featureId, 100)),
      FeatureBoard.Live,
    );
    const ids = new Set(voters.map((v) => v.userId));
    return members.filter((m) => ids.has(m.id));
  });
}

export function notifyEventRecipient(
  env: EdgeEnv,
  tenantId: string,
  event: {
    id: string;
    type: string;
  },
  recipient: {
    id: string;
    email: string;
  },
) {
  return inTenant(
    env,
    tenantId,
    Effect.gen(function* () {
      const title = event.type.replaceAll(".", ": ").replaceAll("_", " ");
      const audit = yield* Audit;
      const email = yield* Email;
      yield* audit.notify(event.id, recipient.id, title);
      yield* email.enqueue(
        `${event.id}:${recipient.id}`,
        recipient.email,
        title,
        `Your organization has an update: ${title}.`,
      );
    }),
    Layer.mergeAll(Audit.Live, Email.Live),
  );
}

export function enrollEventCampaigns(
  env: EdgeEnv,
  tenantId: string,
  event: {
    type: string;
  },
  recipients: {
    email: string;
  }[],
) {
  return Effect.gen(function* () {
    if (!env.ENABLED_MODULES?.split(",").includes("campaigns"))
      return { enrolled: 0 };
    const enrolled = yield* inTenant(
      env,
      tenantId,
      Campaigns.use((s) => s.enrollForTrigger(event.type, recipients)),
      Campaigns.Live,
    );
    return { enrolled };
  });
}

export function publishDomainEvent(
  env: EdgeEnv,
  tenantId: string,
  eventId: string,
) {
  return Effect.gen(function* () {
    return yield* inTenant(
      env,
      tenantId,
      Effect.flatMap(Outbox, (s) => s.published(eventId)),
      Outbox.Live,
    );
  });
}
