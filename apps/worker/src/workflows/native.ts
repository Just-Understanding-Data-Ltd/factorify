import {
  Outbox,
  eventRecipients,
  notifyEventRecipient,
  prepareNativeJob,
  pushNativeEvent,
  resolveTenant,
  settleNativeJob,
  withTenantLayer,
} from "@tx-agent-kit/application";
import {
  eventWorkflowId,
  failure,
  nativeEventId,
  type NativeMessage,
  type PlatformEnv,
} from "@tx-agent-kit/runtime";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { Effect } from "effect";
import { runStep } from "./step";

export class NativeJobWorkflow extends WorkflowEntrypoint<
  PlatformEnv,
  NativeMessage
> {
  async run(event: WorkflowEvent<NativeMessage>, step: WorkflowStep) {
    const { tenantId, eventId } = event.payload;
    const initial = await runStep(
      step,
      this.env,
      "load-native-request",
      (env) =>
        withTenantLayer(env, tenantId, Outbox.Live, () =>
          Effect.gen(function* () {
            const outbox = yield* Outbox;
            const [row] = yield* outbox.get(eventId);
            if (
              !row ||
              row.type !== "native.job.created" ||
              typeof row.payload.jobId !== "string"
            ) {
              return yield* failure("invalid", "Missing native request");
            }
            return { jobId: row.payload.jobId, traceContext: row.traceContext };
          }),
        ),
    );

    const jobId = initial.jobId;
    const job = await runStep(
      step,
      this.env,
      "reserve-and-ready",
      (env) =>
        prepareNativeJob(env, tenantId, jobId).pipe(
          Effect.map((prepared) => ({
            status: prepared.status,
            deadlineAt: prepared.deadlineAt,
          })),
        ),
      { span: "workflow.native.reserve", trace: initial.traceContext },
    );

    if (job.status === "ready") {
      await runStep(
        step,
        this.env,
        "dispatch-native",
        (env) =>
          Effect.gen(function* () {
            const { placement } = yield* resolveTenant(env, tenantId);
            return yield* pushNativeEvent(env, {
              tenantId,
              databaseId: placement.databaseId,
              eventId: nativeEventId("requested", tenantId, jobId),
            });
          }),
        { span: "workflow.native.dispatch", trace: initial.traceContext },
      );

      try {
        await step.waitForEvent("wait-native-result", {
          type: "native-completed",
          timeout: `${Math.max(1, Math.ceil((job.deadlineAt - Date.now()) / 1000))} seconds`,
        });
      } catch (error) {
        if (Date.now() < job.deadlineAt) throw error;
        // The row is authoritative even if completion and timeout raced or the signal was lost.
      }
    }

    const final = await runStep(
      step,
      this.env,
      "settle-native-result",
      (env) =>
        settleNativeJob(env, tenantId, jobId).pipe(
          Effect.map((settled) => ({
            status: settled.status,
            target: settled.target,
          })),
        ),
      { span: "workflow.native.settle", trace: initial.traceContext },
    );

    await runStep(
      step,
      this.env,
      "notify-native-result",
      (env) =>
        Effect.gen(function* () {
          const recipients = yield* eventRecipients(env, tenantId, {
            type: "native.completed",
            featureId: null,
          });
          for (const recipient of recipients) {
            yield* notifyEventRecipient(
              env,
              tenantId,
              {
                id: `native:notification:${tenantId}:${jobId}`,
                type: `native.${final.status}`,
              },
              recipient,
            );
          }
        }),
      { span: "workflow.native.notify", trace: initial.traceContext },
    );

    return { jobId, status: final.status };
  }
}

export const nativeCoordinatorId = (tenantId: string, jobId: string) =>
  eventWorkflowId(tenantId, nativeEventId("created", tenantId, jobId));
