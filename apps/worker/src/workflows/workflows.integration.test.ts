import {
  Credits,
  FeatureBoard,
  Tenancy,
  type OutboxMessage,
} from "@tx-agent-kit/application";
import { seedOrganizationOwner } from "@tx-agent-kit/application/testing";
import {
  dbLayer,
  eventWorkflowId,
  shardBindings,
} from "@tx-agent-kit/runtime";
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "@tx-agent-kit/runtime/testing";
import { Effect, Layer } from "effect";
import { expect, it, vi } from "vitest";
import { databaseWorker as worker } from "../index";
const fixture = async () => {
  const tenantId = crypto.randomUUID(),
    userId = crypto.randomUUID();
  await Effect.runPromise(
    seedOrganizationOwner(env.CONTROL_DB, {
      tenantId,
      userId,
      userName: "Builder",
      organizationName: "Workflow fixture",
    }),
  );
  await Effect.runPromise(
    Effect.flatMap(Tenancy, (s) => s.place(tenantId, "shard-0")).pipe(
      Effect.provide(Tenancy.live(env.CONTROL_DB, shardBindings(env))),
    ),
  );
  return {
    tenantId,
    userId,
    db: dbLayer(env.CONTROL_DB, env.SHARD_0, tenantId),
  };
};
it("executes a durable event workflow and persists idempotent notifications and email", async () => {
  const { tenantId, userId, db } = await fixture();
  const result = await Effect.runPromise(
    Effect.flatMap(FeatureBoard, (s) =>
      s.create(userId, {
        title: "Durable events",
        description: "A saved feature",
      }),
    ).pipe(Effect.provide(FeatureBoard.Live.pipe(Layer.provide(db)))),
  );
  const id = `test-${crypto.randomUUID()}`;
  await using workflow = await introspectWorkflowInstance(env.EVENTS, id);
  await env.EVENTS.create({
    id,
    params: { tenantId, eventId: result.eventId, databaseId: "shard-0" },
  });
  await workflow.waitForStatus("complete");
  expect(await workflow.getOutput()).toEqual({
    eventId: result.eventId,
    notified: 1,
  });
  const notifications = await env.SHARD_0.prepare(
    "SELECT id FROM notifications WHERE tenant_id = ?",
  )
    .bind(tenantId)
    .all();
  expect(notifications.results).toHaveLength(1);
  const emails = await env.SHARD_0.prepare(
    "SELECT id FROM email_sends WHERE tenant_id = ?",
  )
    .bind(tenantId)
    .all();
  expect(emails.results).toHaveLength(1);
});
it("executes maintenance, reclaims an expired hold and preserves financial history", async () => {
  const { tenantId, db } = await fixture();
  const reserveId = crypto.randomUUID();
  await Effect.runPromise(
    Effect.gen(function* () {
      const s = yield* Credits;
      yield* s.grant("seed", 100);
      yield* s.reserve(reserveId, 30, "test");
    }).pipe(Effect.provide(Credits.Live.pipe(Layer.provide(db)))),
  );
  await env.SHARD_0.prepare(
    "UPDATE credit_reservations SET expires_at = 0 WHERE tenant_id = ? AND id = ?",
  )
    .bind(tenantId, reserveId)
    .run();
  const id = `test-${crypto.randomUUID()}`;
  await using workflow = await introspectWorkflowInstance(env.MAINTENANCE, id);
  await env.MAINTENANCE.create({ id, params: { databaseId: "shard-0" } });
  await workflow.waitForStatus("complete");
  expect(
    (
      await Effect.runPromise(
        Effect.flatMap(Credits, (s) => s.account()).pipe(
          Effect.provide(Credits.Live.pipe(Layer.provide(db))),
        ),
      )
    ).balance,
  ).toBe(100);
  expect(
    (
      await env.SHARD_0.prepare(
        "SELECT id FROM credit_ledger WHERE tenant_id = ?",
      )
        .bind(tenantId)
        .all()
    ).results,
  ).toHaveLength(3);
});
it("acknowledges queue redelivery only after verifying an existing durable instance", async () => {
  const { tenantId, userId, db } = await fixture();
  const result = await Effect.runPromise(
    Effect.flatMap(FeatureBoard, (s) =>
      s.create(userId, { title: "Queue recovery", description: "" }),
    ).pipe(Effect.provide(FeatureBoard.Live.pipe(Layer.provide(db)))),
  );
  const body = { tenantId, eventId: result.eventId, databaseId: "shard-0" };
  const id = await eventWorkflowId(tenantId, result.eventId);
  expect(id.length).toBeLessThanOrEqual(128);
  await using workflow = await introspectWorkflowInstance(env.EVENTS, id);
  const message = {
    id: "test",
    timestamp: new Date(),
    attempts: 1,
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  };
  const batch = {
    messages: [message],
    queue: "test",
    metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } satisfies MessageBatch<OutboxMessage>;
  await worker.queue(batch, env);
  await workflow.waitForStatus("complete");
  await worker.queue(batch, env);
  expect(message.ack).toHaveBeenCalledTimes(2);
  expect(message.retry).not.toHaveBeenCalled();
  expect(
    (
      await env.SHARD_0.prepare(
        "SELECT id FROM notifications WHERE tenant_id = ?",
      )
        .bind(tenantId)
        .all()
    ).results,
  ).toHaveLength(1);
});
it("retries a Workflow binding outage without marking the outbox published", async () => {
  const { tenantId, userId, db } = await fixture();
  const result = await Effect.runPromise(
    Effect.flatMap(FeatureBoard, (s) =>
      s.create(userId, { title: "Retry outages", description: "" }),
    ).pipe(Effect.provide(FeatureBoard.Live.pipe(Layer.provide(db)))),
  );
  const message = {
    id: "test",
    timestamp: new Date(),
    attempts: 1,
    body: { tenantId, eventId: result.eventId, databaseId: "shard-0" },
    ack: vi.fn(),
    retry: vi.fn(),
  };
  const EVENTS = {
    create: async () => {
      throw new Error("Binding unavailable");
    },
    get: async () => {
      throw new Error("Binding unavailable");
    },
    createBatch: async () => {
      throw new Error("Binding unavailable");
    },
    deleteBatch: async () => {
      throw new Error("Binding unavailable");
    },
  } satisfies typeof env.EVENTS;
  await worker.queue(
    {
      messages: [message],
      queue: "test",
      metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    } satisfies MessageBatch<OutboxMessage>,
    { ...env, EVENTS },
  );
  expect(message.ack).not.toHaveBeenCalled();
  expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  const event = await env.SHARD_0.prepare(
    "SELECT published_at FROM domain_events WHERE id = ?",
  )
    .bind(result.eventId)
    .first();
  expect(event?.published_at).toBeNull();
});
