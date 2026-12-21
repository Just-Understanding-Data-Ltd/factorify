import {
  loadEventTrace,
  Outbox,
  withTenantLayer,
  nativeDeliveryState,
  loadNativeDispatch,
  failNativeDelivery,
  acceptNativeDelivery,
  pushNativeEvent,
  type OutboxMessage,
} from "@tx-agent-kit/application";
import {
  assertLocalEndpoint,
  observe,
  attempt,
  eventWorkflowId,
  failure,
  fromCause,
  currentTrace,
  type EdgeEnv,
  type PlatformEnv,
  withDatabaseEnv,
  run,
  shardBindings,
  nativeEventTypes,
  validNativeMessage,
} from "@tx-agent-kit/runtime";
import { Effect, Schema } from "effect";
import { supportedEvents } from "./workflows/events";
export { NativeJobWorkflow } from "./workflows/native";
export { EventWorkflow } from "./workflows/events";
export { MaintenanceWorkflow } from "./workflows/maintenance";
export const databaseWorker = {
  async queue(batch: MessageBatch<OutboxMessage>, env: EdgeEnv) {
    for (const message of batch.messages) {
      try {
        const body = message.body;
        if (!validNativeMessage(body))
          throw new Error("Invalid outbox reference");
        const carrier = await run(loadEventTrace(env, body));
        await run(
          observe(
            Effect.gen(function* () {
              if (
                !!env.NATIVE_DISPATCH_QUEUE &&
                batch.queue === env.NATIVE_DISPATCH_QUEUE
              ) {
                const dispatcherUrl = env.NATIVE_DISPATCHER_URL;
                const worktreeId = env.WORKTREE_ID;
                if (
                  env.TEMPORAL_ENABLED !== "true" ||
                  !dispatcherUrl ||
                  !env.NATIVE_BRIDGE_SECRET
                )
                  return yield* failure("unavailable", "Configure native Queue dispatch");
                yield* loadNativeDispatch(env, body);
                const [receipt] = yield* nativeDeliveryState(env, body);
                if (receipt?.status === "accepted") {
                  message.ack();
                  return;
                }
                if (receipt?.status === "dead")
                  return yield* failure(
                      "conflict",
                      "Native delivery is dead; explicitly replay after repair",
                    );
                if (env.ENVIRONMENT === "local" && worktreeId) yield* attempt(() => assertLocalEndpoint(dispatcherUrl, worktreeId, "/health"));
                const dispatchTrace = yield* currentTrace;
                const response = yield* attempt(() =>
                  fetch(new URL("/dispatch", dispatcherUrl), {
                    method: "POST",
                    headers: {
                      ...dispatchTrace,
                      authorization: `Bearer ${env.NATIVE_BRIDGE_SECRET}`,
                      "content-type": "application/json",
                    },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(20000),
                  }),
                );
                if (!response.ok)
                  return yield* failure(
                      "unavailable",
                      "Native dispatcher did not accept this event",
                    );
                const accepted = yield* attempt(() => response.json()).pipe(
                  Effect.flatMap(
                    Schema.decodeUnknownEffect(
                      Schema.Struct({ accepted: Schema.Boolean }),
                    ),
                  ),
                );
                if (!accepted.accepted)
                  return yield* failure(
                      "unavailable",
                      "Native dispatcher did not accept this event",
                    );
                yield* acceptNativeDelivery(env, body);
                message.ack();
                return;
              }
              yield* withTenantLayer(
                env,
                body.tenantId,
                Outbox.Live,
                (placement) =>
                  Effect.gen(function* () {
                    if (placement.databaseId !== body.databaseId)
                      return yield* failure("conflict", "Stale shard placement");
                    const outbox = yield* Outbox;
                    const [event] = yield* outbox.get(body.eventId);
                    if (event && nativeEventTypes.has(event.type)) {
                      yield* pushNativeEvent(env, body);
                      message.ack();
                      return;
                    }
                    if (
                      !event ||
                      (!supportedEvents.has(event.type) &&
                        event.type !== "native.job.created")
                    )
                      return yield* failure(
                        "invalid",
                        "Unsupported or missing outbox event",
                      );
                    const id = yield* attempt(() =>
                      eventWorkflowId(body.tenantId, event.id),
                    );
                    const workflow =
                      event.type === "native.job.created"
                        ? env.NATIVE_JOBS
                        : env.EVENTS;
                    if (!workflow)
                      return yield* failure(
                        "unavailable",
                        "Native coordinator binding missing",
                      );
                    yield* attempt(() =>
                      workflow.create({ id, params: body }),
                    ).pipe(
                      Effect.catch((error) =>
                        Effect.gen(function* () {
                          const existing = yield* attempt(() =>
                            workflow.get(id),
                          );
                          const status = yield* attempt(() =>
                            existing.status(),
                          );
                          if (status.status === "unknown") return yield* error;
                        }),
                      ),
                    );
                    yield* outbox.published(event.id);
                    yield* outbox.delivered(event.id, "cloudflare");
                    message.ack();
                  }),
              );
            }),
            "queue.dispatch",
            env,
            carrier,
          ),
        );
      } catch (error) {
        if (
          !!env.NATIVE_DISPATCH_QUEUE &&
          batch.queue === env.NATIVE_DISPATCH_QUEUE &&
          validNativeMessage(message.body)
        ) {
          try {
            await run(failNativeDelivery(env, message.body, message.attempts));
          } catch {
            /* placement failures remain closed */
          }
        }
        console.error("Queue dispatch failed", { code: fromCause(error).code });
        message.retry({ delaySeconds: 30 });
      }
    }
  },
  async scheduled(controller: ScheduledController, env: EdgeEnv) {
    for (const databaseId of Object.keys(shardBindings(env))) {
      const id = `maintenance-${databaseId}-${Math.floor(controller.scheduledTime / 60000)}`;
      try {
        await env.MAINTENANCE.create({ id, params: { databaseId } });
      } catch (error) {
        const existing = await env.MAINTENANCE.get(id);
        if ((await existing.status()).status === "unknown") throw error;
      }
    }
  },
  fetch() {
    return Response.json({ service: "jobs", ok: true });
  },
} satisfies ExportedHandler<EdgeEnv, OutboxMessage>;

export default {
  queue(batch: MessageBatch<OutboxMessage>, env: PlatformEnv) {
    return withDatabaseEnv(env, (databaseEnv) =>
      databaseWorker.queue(batch, databaseEnv),
    );
  },
  scheduled(controller: ScheduledController, env: PlatformEnv) {
    return withDatabaseEnv(env, (databaseEnv) =>
      databaseWorker.scheduled(controller, databaseEnv),
    );
  },
  fetch: databaseWorker.fetch,
} satisfies ExportedHandler<PlatformEnv, OutboxMessage>;
