import { Credits, Metering } from "@tx-agent-kit/credits";
import { NativeJobSchema, NativeJobs } from "@tx-agent-kit/native-jobs";
import { Outbox, TraceContextSchema } from "@tx-agent-kit/outbox";
import {
  attempt,
  failure,
  nativeEventTypes,
  type DatabaseEnv,
  type DomainError,
  type EdgeEnv,
  type NativeMessage,
} from "@tx-agent-kit/runtime";
import type { TenantPlacement } from "@tx-agent-kit/tenancy";
import { Effect, Layer, Schema } from "effect";
import { inTenant, withTenantLayer } from "./context";
import { NativeTenantServices } from "./layers";
import { pricingPolicy } from "./pricing";

const NativeDispatchServices = Layer.mergeAll(NativeJobs.Live, Outbox.Live);

export const nativeJob = <A>(
  env: DatabaseEnv,
  tenantId: string,
  action: (
    service: typeof NativeJobs.Service,
  ) => Effect.Effect<A, DomainError>,
) => inTenant(env, tenantId, NativeJobs.use(action), NativeJobs.Live);

/** Scoped native dispatch loader reusing the caller's already-resolved tenant layer. */
export function loadNativeDispatchScoped(
  message: NativeMessage,
  placement: TenantPlacement,
): Effect.Effect<NativeDispatch, DomainError, NativeJobs | Outbox> {
  return Effect.gen(function* () {
    if (placement.databaseId !== message.databaseId)
      return yield* failure("conflict", "Stale native job placement");
    const outbox = yield* Outbox;
    const nativeJobs = yield* NativeJobs;
    const [event] = yield* outbox.get(message.eventId);
    if (
      !event ||
      !nativeEventTypes.has(event.type) ||
      typeof event.payload.jobId !== "string"
    )
      return yield* failure("invalid", "Missing or unsupported native event");
    const job = yield* nativeJobs.get(event.payload.jobId);
    if (
      (event.type === "native.completed" &&
        ["requested", "ready", "awaiting_approval"].includes(job.status)) ||
      (event.type === "native.cancelled" && job.status !== "cancelled")
    )
      return yield* failure("invalid", "Native event does not match durable job state");
    return { event, job, databaseId: placement.databaseId };
  });
}

export function loadNativeDispatch(env: DatabaseEnv, message: NativeMessage) {
  return withTenantLayer(
    env,
    message.tenantId,
    NativeDispatchServices,
    (placement) => loadNativeDispatchScoped(message, placement),
  );
}

/**
 * Reserve credits (or open metered budget) and transition a requested native job to ready.
 * Resolves tenant placement once and does NOT duplicate queue push (NativeJobWorkflow owns dispatch).
 */
export function prepareNativeJob(
  env: EdgeEnv,
  tenantId: string,
  jobId: string,
) {
  return withTenantLayer(env, tenantId, NativeTenantServices, () =>
    Effect.gen(function* () {
      const nativeJobs = yield* NativeJobs;
      const credits = yield* Credits;
      const meteringService = yield* Metering;

      const job = yield* nativeJobs.get(jobId);
      if (job.status !== "requested") return job;
      if (env.TEMPORAL_ENABLED !== "true")
        return yield* nativeJobs.cancel(jobId);
      const remaining = job.deadlineAt - Date.now();
      if (remaining <= 0) return yield* nativeJobs.expire(jobId);

      const funded = yield* (
        job.billingMode === "metered"
          ? Effect.gen(function* () {
              const policy = job.pricingPolicyId
                ? pricingPolicy(job.pricingPolicyId)
                : undefined;
              if (!policy)
                return yield* failure("invalid", "Unknown native pricing policy");
              yield* meteringService.open(
                job.id,
                job.credits,
                policy,
                job.deadlineAt,
              );
              return true;
            })
          : credits
              .reserveInternal(
                job.id,
                job.credits,
                `native:${job.target}:${job.kind}`,
                Math.min(86400000, remaining + 3600000),
              )
              .pipe(Effect.as(true))
      ).pipe(
        Effect.catchTag("DomainError", (error) =>
          error.code === "conflict"
            ? nativeJobs.cancel(jobId).pipe(Effect.as(false))
            : Effect.fail(error),
        ),
      );

      if (!funded) return yield* nativeJobs.get(jobId);
      return yield* nativeJobs.ready(jobId);
    }),
  );
}

export function settleNativeJob(env: EdgeEnv, tenantId: string, jobId: string) {
  return withTenantLayer(env, tenantId, NativeTenantServices, () =>
    Effect.gen(function* () {
      const nativeJobs = yield* NativeJobs;
      const credits = yield* Credits;
      const meteringService = yield* Metering;

      let job = yield* nativeJobs.get(jobId);
      if (
        job.status === "requested" ||
        job.status === "ready" ||
        job.status === "awaiting_approval"
      )
        job = yield* nativeJobs.expire(jobId);

      if (job.billingMode === "metered") {
        yield* meteringService
          .close(jobId)
          .pipe(
            Effect.catchTag("DomainError", (error) =>
              error.code === "not_found"
                ? Effect.succeed(null)
                : Effect.fail(error),
            ),
          );
        return job;
      }

      yield* (
        job.status === "succeeded"
          ? credits.commitInternal(job.id, job.credits)
          : credits.releaseInternal(job.id)
      ).pipe(
        Effect.catchTag("DomainError", (error) =>
          job.status !== "succeeded" && error.code === "not_found"
            ? Effect.succeed(null)
            : Effect.fail(error),
        ),
      );
      return job;
    }),
  );
}

export function acceptNativeDelivery(env: DatabaseEnv, message: NativeMessage) {
  return inTenant(
    env,
    message.tenantId,
    Outbox.use((s) => s.delivered(message.eventId, "temporal")),
    Outbox.Live,
  );
}

/**
 * Push a verified native outbox event to the dispatch queue once (idempotent against
 * already-accepted deliveries). Resolves tenant placement once.
 */
export function pushNativeEvent(env: EdgeEnv, message: NativeMessage) {
  return withTenantLayer(
    env,
    message.tenantId,
    NativeDispatchServices,
    (placement) =>
      Effect.gen(function* () {
        yield* loadNativeDispatchScoped(message, placement);
        if (env.TEMPORAL_ENABLED !== "true")
          return yield* failure("unavailable", "Temporal is disabled");
        if (env.NATIVE_TRANSPORT === "postgres") return { ok: true };
        const outbox = yield* Outbox;
        const [receipt] = yield* outbox.delivery(message.eventId, "temporal");
        if (receipt?.status === "accepted") return { ok: true };
        const dispatch = env.NATIVE_DISPATCH;
        if (!dispatch)
          return yield* failure("unavailable", "Native dispatch Queue is missing");
        yield* attempt(() => dispatch.send(message));
        return { ok: true };
      }),
  );
}

/** A native job with the outbox event that drives it; also the native bridge's "load" response body. */
export const NativeDispatchSchema = Schema.Struct({
  event: Schema.Struct({
    id: Schema.String,
    type: Schema.String,
    traceContext: Schema.optionalKey(Schema.NullOr(TraceContextSchema)),
  }),
  job: NativeJobSchema,
  databaseId: Schema.String,
});
export type NativeDispatch = typeof NativeDispatchSchema.Type;

export function failNativeDelivery(
  env: DatabaseEnv,
  message: NativeMessage,
  attempts: number,
) {
  return withTenantLayer(
    env,
    message.tenantId,
    NativeDispatchServices,
    (placement) =>
      Effect.gen(function* () {
        yield* loadNativeDispatchScoped(message, placement);
        const outbox = yield* Outbox;
        return yield* outbox.deliveryFailed(message.eventId, attempts);
      }),
  );
}

export function nativeDeliveryState(env: DatabaseEnv, message: NativeMessage) {
  return inTenant(
    env,
    message.tenantId,
    Outbox.use((s) => s.delivery(message.eventId, "temporal")),
    Outbox.Live,
  );
}

export const loadEventTrace = (env: DatabaseEnv, message: NativeMessage) =>
  inTenant(
    env,
    message.tenantId,
    Outbox.use((s) => s.get(message.eventId)),
    Outbox.Live,
  ).pipe(Effect.map((rows) => rows[0]?.traceContext ?? null));
