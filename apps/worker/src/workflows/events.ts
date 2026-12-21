import {
  enrollEventCampaigns,
  eventRecipients,
  loadDomainEvent,
  notifyEventRecipient,
  type OutboxMessage,
} from "@tx-agent-kit/application";
import type { PlatformEnv } from "@tx-agent-kit/runtime";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { runStep } from "./step";

export { supportedEvents } from "@tx-agent-kit/application";

export class EventWorkflow extends WorkflowEntrypoint<
  PlatformEnv,
  OutboxMessage
> {
  async run(event: WorkflowEvent<OutboxMessage>, step: WorkflowStep) {
    const { tenantId, eventId } = event.payload;
    const domainEvent = await runStep(
      step,
      this.env,
      "load-event",
      (env) => loadDomainEvent(env, tenantId, eventId),
      { nonRetryableCodes: ["invalid"] },
    );
    const recipients = await runStep(
      step,
      this.env,
      "resolve-recipients",
      (env) => eventRecipients(env, tenantId, domainEvent),
      { span: "workflow.recipients", trace: domainEvent.traceContext },
    );
    await runStep(
      step,
      this.env,
      "enroll-campaigns",
      (env) => enrollEventCampaigns(env, tenantId, domainEvent, recipients),
      { span: "workflow.enroll", trace: domainEvent.traceContext },
    );
    for (const recipient of recipients) {
      await runStep(
        step,
        this.env,
        `notify-${recipient.id}`,
        (env) => notifyEventRecipient(env, tenantId, domainEvent, recipient),
        { span: "workflow.notify", trace: domainEvent.traceContext },
      );
    }
    return { eventId: domainEvent.id, notified: recipients.length };
  }
}
