import {
  prepareNativeJob,
  nativeJob,
  resolveTenant,
  placeTenant,
  inTenantDatabase,
  Credits,
  Outbox,
} from "@tx-agent-kit/application";
import { seedOrganizationOwner } from "@tx-agent-kit/application/testing";
import {
  nativeEventId,
  run,
  observe,
  type NativeMessage,
} from "@tx-agent-kit/runtime";
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "@tx-agent-kit/runtime/testing";
import { assert, expect, it, vi } from "vitest";
import { databaseWorker } from "../index";
import { nativeCoordinatorId } from "./native";
const fixture = async () => {
  const traceId = crypto.randomUUID().replaceAll("-", "");
  const tenantId = crypto.randomUUID(),
    userId = crypto.randomUUID(),
    id = crypto.randomUUID();
  await run(
    seedOrganizationOwner(env.CONTROL_DB, {
      tenantId,
      userId,
      userName: "Native",
      organizationName: "Native",
    }),
  );
  await run(placeTenant(env, tenantId, "shard-0"));
  await run(
    inTenantDatabase(
      env,
      env.SHARD_0,
      tenantId,
      Credits.use((s) => s.grant("fixture", 20)),
      Credits.Live,
    ),
  );
  await run(
    observe(
      nativeJob(env, tenantId, (s) =>
        s.request({
          id,
          target: "rendering",
          kind: "smoke",
          input: {},
          credits: 2,
          deadlineAt: Date.now() + 60000,
        }),
      ),
      "test.native.request",
      {},
      { traceparent: `00-${traceId}-1234567890abcdef-01` },
    ),
  );
  return { tenantId, id, traceId };
};
it("runs the real Cloudflare coordinator, waits for native completion and settles credits", async () => {
  const { tenantId, id, traceId } = await fixture();
  const jobs = env.NATIVE_JOBS;
  assert(jobs, "the test worker binds NATIVE_JOBS");
  const workflowId = await nativeCoordinatorId(tenantId, id);
  await using workflow = await introspectWorkflowInstance(
    jobs,
    workflowId,
  );
  await jobs.create({
    id: workflowId,
    params: {
      tenantId,
      databaseId: "shard-0",
      eventId: nativeEventId("created", tenantId, id),
    },
  });
  const deadline = Date.now() + 5000;
  while (
    (await run(nativeJob(env, tenantId, (s) => s.get(id)))).status !== "ready"
  ) {
    if (Date.now() > deadline)
      throw new Error(
        "Coordinator did not become ready: " +
          JSON.stringify(
            await (await jobs.get(workflowId)).status(),
          ),
      );
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect((await run(nativeJob(env, tenantId, (s) => s.get(id)))).status).toBe(
    "ready",
  );
  const [requested] = await run(
    inTenantDatabase(
      env,
      env.SHARD_0,
      tenantId,
      Outbox.use((s) => s.get(nativeEventId("requested", tenantId, id))),
      Outbox.Live,
    ),
  );
  expect(requested.traceContext?.traceparent.split("-")[1]).toBe(traceId);
  await run(
    nativeJob(env, tenantId, (s) => s.complete(id, "succeeded", { ok: true })),
  );
  await (
    await jobs.get(workflowId)
  ).sendEvent({ type: "native-completed", payload: { jobId: id } });
  await workflow.waitForStatus("complete");
  expect(await workflow.getOutput()).toEqual({
    jobId: id,
    status: "succeeded",
  });
  const usage = await env.SHARD_0.prepare(
    "SELECT amount FROM usage_records WHERE tenant_id=? AND reservation_id=?",
  )
    .bind(tenantId, id)
    .all();
  expect(usage.results).toHaveLength(1);
  expect(usage.results[0].amount).toBe(2);
});
it("only acknowledges Queue push after acceptance and stops recovery after retry exhaustion", async () => {
  const { tenantId, id } = await fixture();
  await run(
    prepareNativeJob({ ...env, TEMPORAL_ENABLED: "true" }, tenantId, id),
  );
  const { placement } = await run(resolveTenant(env, tenantId));
  const body = {
    tenantId,
    databaseId: placement.databaseId,
    eventId: nativeEventId("requested", tenantId, id),
  };
  const nativeEnv = {
    ...env,
    TEMPORAL_ENABLED: "true",
    NATIVE_TRANSPORT: "queue",
    NATIVE_DISPATCH_QUEUE: "test-native-dispatch",
    NATIVE_DISPATCHER_URL: "https://dispatcher.example.test",
    NATIVE_BRIDGE_SECRET: "native-secret-at-least-32-characters-long",
  };
  const message = {
    id: "test",
    timestamp: new Date(),
    body,
    attempts: 6,
    ack: vi.fn(),
    retry: vi.fn(),
  };
  const batch = {
    queue: "test-native-dispatch",
    metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
    ackAll: vi.fn(),
    retryAll: vi.fn(),
    messages: [message],
  } satisfies MessageBatch<NativeMessage>;
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response(JSON.stringify({ accepted: false }), { status: 503 }),
    );
  try {
    await databaseWorker.queue(batch, nativeEnv);
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    const receipt = await env.SHARD_0.prepare(
      "SELECT status FROM event_deliveries WHERE tenant_id=? AND event_id=? AND consumer='temporal'",
    )
      .bind(tenantId, body.eventId)
      .first();
    expect(receipt?.status).toBe("dead");
    await run(
      inTenantDatabase(
        env,
        env.SHARD_0,
        tenantId,
        Outbox.use((s) => s.replay(body.eventId)),
        Outbox.Live,
      ),
    );
    fetch.mockResolvedValue(
      new Response(JSON.stringify({ accepted: true }), { status: 200 }),
    );
    await databaseWorker.queue(batch, nativeEnv);
    expect(message.ack).toHaveBeenCalledOnce();
    const accepted = await env.SHARD_0.prepare(
      "SELECT status FROM event_deliveries WHERE tenant_id=? AND event_id=? AND consumer='temporal'",
    )
      .bind(tenantId, body.eventId)
      .first();
    expect(accepted?.status).toBe("accepted");
  } finally {
    fetch.mockRestore();
  }
});
