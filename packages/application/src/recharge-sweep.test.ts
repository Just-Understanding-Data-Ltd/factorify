import { StripePayments } from "@tx-agent-kit/billing";
import {
  DomainError,
  failure,
  run,
  type JsonObject,
} from "@tx-agent-kit/runtime";
import { Effect, Layer } from "effect";
import type Stripe from "stripe";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sweepRecharge } from "./billing-events";
import { placeTenant } from "./context";
import { memoryD1 } from "./memory-d1.test-support";

const tenantId = "tenant-1";
let harness: Effect.Success<ReturnType<typeof memoryD1>>;
beforeEach(async () => {
  harness = await run(
    memoryD1({
      STRIPE_SECRET_KEY: "sk_test_fixture",
      STRIPE_TOPUP_PRICE_ID: "price_fixture",
      STRIPE_TOPUP_CREDITS: "10",
    }),
  );
  const { env } = harness;
  await run(placeTenant(env, tenantId, "shard-0"));
  await env.SHARD_0.prepare(
    "INSERT INTO credit_accounts (tenant_id, balance, created_at) VALUES (?, 0, 0)",
  )
    .bind(tenantId)
    .run();
  await env.CONTROL_DB.prepare(
    "INSERT INTO subscriptions (tenant_id, stripe_customer_id, updated_at) VALUES (?, 'cus_fixture', 0)",
  )
    .bind(tenantId)
    .run();
  await env.CONTROL_DB.prepare(
    "INSERT INTO billing_preferences (tenant_id, enabled, threshold, monthly_limit_cents) VALUES (?, 1, 10, 1000)",
  )
    .bind(tenantId)
    .run();
});
afterEach(() => run(harness.dispose));

const price = {
  id: "price_fixture",
  object: "price",
  active: true,
  billing_scheme: "per_unit",
  created: 0,
  currency: "gbp",
  custom_unit_amount: null,
  livemode: false,
  lookup_key: null,
  metadata: {},
  nickname: null,
  product: "prod_fixture",
  recurring: null,
  tax_behavior: null,
  tiers_mode: null,
  transform_quantity: null,
  type: "one_time",
  unit_amount: 100,
  unit_amount_decimal: null,
} satisfies Stripe.Price;

const customer = {
  id: "cus_fixture",
  object: "customer",
  balance: 0,
  created: 0,
  default_source: null,
  description: null,
  email: null,
  invoice_settings: {
    custom_fields: null,
    default_payment_method: "pm_fixture",
    footer: null,
    rendering_options: null,
  },
  livemode: false,
  metadata: {},
  shipping: null,
} satisfies Stripe.Customer;

const unused = () => Effect.fail(failure("unavailable", "Not used"));

const payments = (cause: JsonObject) =>
  Layer.succeed(StripePayments, {
    price: () => Effect.succeed(price),
    customer: () => Effect.succeed(customer),
    intent: unused,
    charge: () =>
      Effect.fail(
        new DomainError({ code: "unavailable", message: "Stripe failed", cause }),
      ),
    createCustomer: unused,
    createPortalSession: unused,
    createCheckoutSession: unused,
    listInvoices: unused,
  });

const sweep = (cause: JsonObject) =>
  run(sweepRecharge(harness.env.SHARD_0, harness.env, payments(cause), "shard-0"));

const preference = () =>
  harness.env.CONTROL_DB.prepare(
    "SELECT status, pending_payment_intent_id FROM billing_preferences WHERE tenant_id = ?",
  )
    .bind(tenantId)
    .first<{ status: string; pending_payment_intent_id: string | null }>();

const notifications = () =>
  harness.env.SHARD_0.prepare(
    "SELECT type FROM domain_events WHERE tenant_id = ? ORDER BY type",
  )
    .bind(tenantId)
    .all<{ type: string }>()
    .then((rows) => rows.results.map((row) => row.type));

it("releases the claim without disabling recharge when the charge outcome is unknown", async () => {
  await sweep({ type: "StripeConnectionError", message: "Request timed out" });

  expect(await preference()).toEqual({
    status: "idle",
    pending_payment_intent_id: null,
  });
  expect(await notifications()).toEqual([]);
});

it("marks recharge failed and notifies the tenant when the card is declined", async () => {
  await sweep({
    type: "StripeCardError",
    payment_intent: {
      id: "pi_declined",
      status: "requires_payment_method",
      client_secret: "secret_declined",
    },
  });

  expect(await preference()).toEqual({
    status: "failed",
    pending_payment_intent_id: null,
  });
  expect(await notifications()).toEqual(["billing.payment_failed"]);
});

it("keeps 3DS recovery when the declined intent requires action", async () => {
  await sweep({
    payment_intent: {
      id: "pi_action",
      status: "requires_action",
      client_secret: "secret_action",
    },
  });

  expect(await preference()).toEqual({
    status: "requires_action",
    pending_payment_intent_id: "pi_action",
  });
  expect(await notifications()).toEqual(["billing.recharge_requires_action"]);
});
