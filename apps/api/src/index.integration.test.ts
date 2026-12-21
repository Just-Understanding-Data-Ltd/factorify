import type { JsonValue } from "@tx-agent-kit/runtime";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "@tx-agent-kit/runtime/testing";
import { assert, expect, it } from "vitest";
import { Schema } from "effect";
import { databaseApi as api } from "./index";
const call = async (
  path: string,
  body?: JsonValue,
  cookie?: string,
  method = body === undefined ? "GET" : "POST",
) => {
  const ctx = createExecutionContext();
  const init: RequestInit = {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
      origin: "http://localhost:3310",
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await api.fetch(
    new Request(`http://localhost:3310${path}`, init),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
};
const signup = async () => {
  const response = await call("/api/auth/sign-up/email", {
    name: "Builder",
    email: `${crypto.randomUUID()}@example.test`,
    password: "a-strong-test-password-123",
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert(cookie, "sign-up sets a session cookie");
  return cookie;
};
it("runs signup, org creation, tenant bootstrap and feature CRUD through Effect HttpApi", async () => {
  const cookie = await signup();
  const orgResponse = await call(
    "/api/auth/organization/create",
    { name: "Test workspace", slug: `workspace-${crypto.randomUUID()}` },
    cookie,
  );
  expect(orgResponse.status).toBe(200);
  const org: { id: string } = await orgResponse.json();
  expect(
    (await call(`/api/organizations/${org.id}/credits`, undefined, cookie))
      .status,
  ).toBe(503);
  const bootstrap = await call(
    `/api/organizations/${org.id}/bootstrap`,
    {},
    cookie,
  );
  expect(bootstrap.status).toBe(200);
  const created = await call(
    `/api/organizations/${org.id}/features`,
    { title: "Make search better", description: "A global search" },
    cookie,
  );
  expect(created.status).toBe(200);
  const feature: { id: string; title: string } = await created.json();
  expect(feature.title).toBe("Make search better");
  expect(
    (
      await call(
        `/api/organizations/${org.id}/features/${feature.id}/vote`,
        {},
        cookie,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await call(
        `/api/organizations/${org.id}/features/${feature.id}`,
        { status: "planned" },
        cookie,
        "PATCH",
      )
    ).status,
  ).toBe(200);
  const audit = await env.SHARD_0.prepare(
    "SELECT action FROM audit_log WHERE tenant_id = ?",
  )
    .bind(org.id)
    .all();
  expect(audit.results).toHaveLength(2);
  const invalid = await call(
    `/api/organizations/${org.id}/features`,
    { title: "", description: "" },
    cookie,
  );
  expect(invalid.status).toBe(400);
});
it("rejects anonymous and foreign-tenant reads and writes", async () => {
  expect((await call("/api/organizations")).status).toBe(401);
  const cookie = await signup();
  expect(
    (await call("/api/organizations/foreign/features", undefined, cookie))
      .status,
  ).toBe(403);
  expect(
    (await call("/api/organizations/foreign/bootstrap", {}, cookie)).status,
  ).toBe(403);
  expect(
    (await call("/api/organizations/foreign/credits", undefined, cookie))
      .status,
  ).toBe(403);
});
it("rejects forged Stripe webhooks before any database mutation", async () => {
  const ctx = createExecutionContext();
  const response = await api.fetch(
    new Request("http://localhost:3310/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": "t=123,v1=forged" },
      body: '{"id":"forged"}',
    }),
    {
      ...env,
      STRIPE_SECRET_KEY: "sk_test_unused",
      STRIPE_WEBHOOK_SECRET: "whsec_unused",
    },
    ctx,
  );
  expect(response.status).toBe(400);
  expect(
    await env.CONTROL_DB.prepare(
      "SELECT id FROM billing_webhook_events WHERE id = ?",
    )
      .bind("forged")
      .first(),
  ).toBeNull();
});

it("immediately signs in a newly registered account and permits a subsequent email sign-in", async () => {
  const email = `${crypto.randomUUID()}@example.test`,
    password = "immediate-signin-password-123";
  const registration = await call("/api/auth/sign-up/email", {
    name: "Immediate access",
    email,
    password,
  });
  expect(registration.status).toBe(200);
  const cookie = registration.headers.get("set-cookie")?.split(";")[0];
  expect(cookie).toBeTruthy();
  const session = await call("/api/auth/get-session", undefined, cookie);
  expect(session.status).toBe(200);
  expect(await session.json()).toMatchObject({ user: { email } });
  expect((await call("/api/organizations", undefined, cookie)).status).toBe(
    200,
  );
  await call("/api/auth/sign-out", {}, cookie);
  const signin = await call("/api/auth/sign-in/email", { email, password });
  expect(signin.status).toBe(200);
  expect(signin.headers.get("set-cookie")).toBeTruthy();
  const denied = await call("/api/auth/sign-in/email", {
    email,
    password: "wrong-password-123",
  });
  expect(denied.status).toBe(401);
});

it("reports billing availability instead of offering broken checkout and portal actions", async () => {
  const cookie = await signup();
  const response = await call(
    "/api/auth/organization/create",
    { name: "Billing review", slug: crypto.randomUUID() },
    cookie,
  );
  const org: { id: string } = await response.json();
  await call(`/api/organizations/${org.id}/bootstrap`, {}, cookie);
  const capabilities = await call(
    `/api/organizations/${org.id}/billing/capabilities`,
    undefined,
    cookie,
  );
  expect(capabilities.status).toBe(200);
  expect(await capabilities.json()).toMatchObject({
    checkoutAvailable: false,
    portalAvailable: false,
    message: expect.stringContaining("not configured"),
  });
  expect(
    (await call(`/api/organizations/${org.id}/billing/checkout`, {}, cookie))
      .status,
  ).toBe(503);
});
it("returns complete workspace contracts after a fresh signin and supports explicit organization updates", async () => {
  const cookie = await signup();
  const response = await call(
    "/api/organizations",
    { name: "Teams", slug: crypto.randomUUID() },
    cookie,
  );
  expect(response.status).toBe(200);
  const org = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
    await response.json(),
  );
  const created = await call(
    `/api/organizations/${org.id}/workspaces`,
    { name: "Prototype" },
    cookie,
  );
  expect(created.status).toBe(200);
  const workspace = Schema.decodeUnknownSync(
    Schema.Struct({ id: Schema.String, memberCount: Schema.Number }),
  )(await created.json());
  expect(workspace.memberCount).toBe(0);
  const delivery = await call(
    `/api/organizations/${org.id}/email/delivery`,
    undefined,
    cookie,
  );
  expect(delivery.status).toBe(200);
  expect(await delivery.json()).toMatchObject({
    mode: "preview",
    message: expect.stringContaining("no email is sent"),
  });
  const changed = await call(
    `/api/organizations/${org.id}/workspaces/${workspace.id}`,
    { name: "Renamed" },
    cookie,
    "PATCH",
  );
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({ name: "Renamed" });
});
