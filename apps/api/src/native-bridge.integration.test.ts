import type { JsonValue } from "@tx-agent-kit/runtime";
import { assert, expect, it, vi } from "vitest";
import { Schema } from "effect";
import {
  nativeJob,
  prepareNativeJob,
  resolveTenant,
  placeTenant,
  inTenantDatabase,
  Credits,
} from "@tx-agent-kit/application";
import { nativeEventId, run } from "@tx-agent-kit/runtime";
import { env } from "@tx-agent-kit/runtime/testing";
import { nativeBridge } from "./native-bridge";
const secret = "test-native-bridge-secret-at-least-32-characters";
const testEnv = {
  ...env,
  TEMPORAL_ENABLED: "true",
  NATIVE_BRIDGE_SECRET: secret,
};
const fixture = async () => {
  const tenantId = crypto.randomUUID(),
    id = crypto.randomUUID();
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
    nativeJob(testEnv, tenantId, (s) =>
      s.request({
        id,
        target: "rendering",
        kind: "smoke",
        input: {},
        credits: 1,
        deadlineAt: Date.now() + 60000,
      }),
    ),
  );
  await run(prepareNativeJob(testEnv, tenantId, id));
  const { placement } = await run(resolveTenant(testEnv, tenantId));
  return {
    tenantId,
    id,
    message: {
      eventId: nativeEventId("requested", tenantId, id),
      tenantId,
      databaseId: placement.databaseId,
    },
  };
};
const request = (action: string, body: JsonValue, token = secret) =>
  new Request(`http://localhost/api/internal/native/${action}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
it("authenticates native bridge calls and uses stored targets and placement", async () => {
  const { message } = await fixture();
  expect(
    (await nativeBridge(request("load", message, "wrong"), testEnv)).status,
  ).toBe(401);
  const response = await nativeBridge(
    request("load", { ...message, target: "agent-runtime" }),
    testEnv,
  );
  const loaded = Schema.decodeUnknownSync(
    Schema.Struct({ job: Schema.Struct({ target: Schema.String }) }),
  )(await response.json());
  expect(loaded.job.target).toBe("rendering");
  expect(
    (
      await nativeBridge(
        request("load", { ...message, databaseId: "wrong" }),
        testEnv,
      )
    ).status,
  ).toBe(409);
  expect(
    (
      await nativeBridge(
        request("load", { ...message, tenantId: crypto.randomUUID() }),
        testEnv,
      )
    ).status,
  ).toBe(503);
});
it("restarts an errored coordinator from the durable result while respecting explicit termination", async () => {
  const { tenantId, id, message } = await fixture();
  await run(
    nativeJob(testEnv, tenantId, (s) =>
      s.complete(id, "succeeded", { ok: true }),
    ),
  );
  const order: string[] = [];
  const restart = vi.fn(async () => {
    order.push("restart");
  });
  const sendEvent = vi.fn(async () => {
    order.push("wake");
  });
  const instance = {
    id: "test",
    pause: async () => {},
    resume: async () => {},
    terminate: async () => {},
    delete: async () => {},
    status: async (): Promise<InstanceStatus> => ({ status: "errored" }),
    restart,
    sendEvent,
  };
  const jobs = testEnv.NATIVE_JOBS;
  assert(jobs, "the test worker binds NATIVE_JOBS");
  const nativeEnv = {
    ...testEnv,
    NATIVE_JOBS: {
      create: jobs.create.bind(jobs),
      createBatch: jobs.createBatch.bind(jobs),
      deleteBatch: jobs.deleteBatch.bind(jobs),
      get: async () => instance,
    },
  };
  const body = { ...message, eventId: nativeEventId("completed", tenantId, id) };
  expect((await nativeBridge(request("wake", body), nativeEnv)).status).toBe(
    200,
  );
  expect(order).toEqual(["restart", "wake"]);
  instance.status = async () => ({ status: "terminated" });
  expect((await nativeBridge(request("wake", body), nativeEnv)).status).toBe(
    200,
  );
  expect(restart).toHaveBeenCalledOnce();
  expect(sendEvent).toHaveBeenCalledOnce();
});

it("returns 400 when NativeMeterCommand payload is invalid instead of 503", async () => {
  const { message } = await fixture();
  const response = await nativeBridge(
    request("meter", { ...message, action: "invalid-action" }),
    testEnv,
  );
  expect(response.status).toBe(400);
});
