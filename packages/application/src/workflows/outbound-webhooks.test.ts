/** What the outbound webhooks are told of real runs, and how the control plane goes on when a receiver does not. */
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { type DeliveryOutcome, OutboundWebhookBodySchema, RETRY_DELAYS_SEC, verifyDelivery } from "@domains/audit";
import { WORKSPACE_BUDGET_EXCEEDED } from "@factorify/sdk/protocol";
import { execute, failureCode } from "../platform/testing";
import type { AlertNotifier } from "../platform/adapters";
import { makeWebhookSender, type NameLookup, type WebhookRequest } from "../platform/webhook-sender";
import { deliverOutboundWebhooks, runOutboundWebhookDelivery } from "./outbound-webhooks";
import { failed, later, ok, review, T0, t, useWorkflowTest } from "./run-workflow/testing";

useWorkflowTest();

const readBody = Schema.decodeSync(Schema.fromJsonString(OutboundWebhookBodySchema));

/** Move the clock, of the runs and of the deliveries alike. */
const pass = (ms: number) => Effect.sync(() => later(ms)).pipe(Effect.andThen(TestClock.adjust(ms)));

/** A webhook, with the secret that is told once. */
const webhook = Effect.fnUntraced(function* (name: string, more: { readonly workspaceId?: string; readonly events?: ReadonlyArray<string>; readonly workbenchUrl?: string } = {}) {
  const { output } = yield* execute(t.deps, "outboundWebhooks.create", {
    name,
    url: `https://${name}.example.com/hooks`,
    events: more.events ?? ["run.waiting_for_review", "run.completed", "run.failed"],
    ...(more.workspaceId === undefined ? {} : { workspaceId: more.workspaceId }),
    ...(more.workbenchUrl === undefined ? {} : { workbenchUrl: more.workbenchUrl }),
  });
  const made = yield* Schema.decodeUnknownEffect(Schema.Struct({ webhook: Schema.Struct({ id: Schema.String }), signingSecretOnce: Schema.String }))(output);
  return { id: made.webhook.id, secret: made.signingSecretOnce, name };
});

/** Receivers that answer as the test says. What each was sent is kept, by the name in its address. */
const receivers = (answer: (name: string, request: WebhookRequest) => Effect.Effect<DeliveryOutcome> = () => Effect.succeed({ ok: true, status: 200 })) => {
  const sent: Array<{ readonly to: string; readonly request: WebhookRequest }> = [];
  /** The titles of what people were emailed. */
  const emailed: Array<string> = [];
  const notifier: AlertNotifier = { sendAlert: ({ title }) => Effect.sync(() => void emailed.push(title)) };
  const deps = {
    ...t.deps,
    notifier,
    webhookSender: {
      send: (request: WebhookRequest) =>
        Effect.suspend(() => {
          const to = new URL(request.url).hostname.replace(".example.com", "");
          sent.push({ to, request });
          return answer(to, request);
        }),
      refusalOf: () => Effect.succeed(undefined),
    },
  };
  /** `type runId` of what a receiver was sent, in the order it came. */
  const got = (name: string) => sent.filter(({ to }) => to === name).map(({ request }) => readBody(request.body)).map(({ type, data }) => `${type} ${String(data["runId"] ?? "")}`.trim());
  return { deps, sent, emailed, got, bodies: (name: string) => sent.filter(({ to }) => to === name).map(({ request }) => readBody(request.body)) };
};

/** What a delivery said, without its id, which is seen to be one. */
const told = ({ id, ...body }: ReturnType<typeof readBody>) => {
  expect(id).toMatch(/^owd_[0-9a-f]{16}$/);
  return body;
};

/** Queue runs for a workspace, or for none. */
const push = (workspaceId: string | undefined, ...runIds: ReadonlyArray<string>) =>
  t.deps.queueAndon.pushBatch("default", {
    factoryId: "fac",
    armId: "auto",
    ...(workspaceId === undefined ? {} : { workspaceId }),
    items: runIds.map((runId) => ({ runId, title: `Title of ${runId}`, payloadJson: JSON.stringify({ runId }) })),
  });

const deliveriesOf = (webhookId: string) =>
  execute(t.deps, "outboundWebhooks.listDeliveries", { webhookId }).pipe(
    Effect.map(({ output }) => Schema.decodeUnknownSync(Schema.Struct({ deliveries: Schema.Array(Schema.Struct({ eventType: Schema.String, status: Schema.String, attempts: Schema.Number, lastError: Schema.NullOr(Schema.String) })) }))(output).deliveries),
  );
const viewOf = (webhookId: string) =>
  execute(t.deps, "outboundWebhooks.get", { webhookId }).pipe(
    Effect.map(({ output }) => Schema.decodeUnknownSync(Schema.Struct({ webhook: Schema.Struct({ enabled: Schema.Boolean, failureCount: Schema.Number, lastStatus: Schema.NullOr(Schema.String), lastError: Schema.NullOr(Schema.String), pendingDeliveries: Schema.Number }) }))(output).webhook),
  );

describe("what the outbound webhooks are told of a run", () => {
  // @spec INV-DISPATCH-123
  it.effect("is that it waits for a review, with where to decide it, and that it passed, with what it cost and how long it took", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const product = yield* webhook("product", { workspaceId: "north", workbenchUrl: "https://factory.example.com" });
    yield* webhook("everything");
    yield* webhook("south", { workspaceId: "south" });
    const { deps, sent, got, bodies } = receivers();

    yield* push("north", "n1");
    const run = yield* t.take("n1");
    yield* run.startStep("write");
    yield* run.finishStep("write", ok("draft"), { costMillicents: 150_000, providerId: "p" });
    yield* run.ask(review("check"));
    yield* pass(30_000);
    yield* run.waitFor("check");
    const approvalId = yield* t.gate("n1", "check");
    yield* deliverOutboundWebhooks(deps);

    const about = { runId: "n1", factoryId: "fac", workspaceId: "north", title: "Title of n1" };
    expect(bodies("product").map(told)).toEqual([
      {
        type: "run.waiting_for_review",
        createdAt: new Date(T0 + 30_000).toISOString(),
        data: { ...about, approvalId, reviewName: "check", reviewUrl: "https://factory.example.com/annotate/n1?entry=check" },
      },
    ]);
    // A webhook with no workbench address is given the path.
    expect(bodies("everything")[0]?.data).toMatchObject({ approvalId, reviewUrl: "/annotate/n1?entry=check" });

    yield* t.decide("n1", "check", "approved");
    yield* pass(60_000);
    expect(yield* (yield* t.take("n1")).finish()).toBe("passed");
    yield* deliverOutboundWebhooks(deps);
    expect(bodies("product").map(told)[1]).toEqual({
      type: "run.completed",
      createdAt: new Date(T0 + 90_000).toISOString(),
      data: { ...about, status: "passed", costUsd: 1.5, durationMs: 90_000 },
    });
    expect(got("everything")).toEqual(["run.waiting_for_review n1", "run.completed n1"]);
    expect(got("south")).toEqual([]);

    // Each is signed with the secret of its webhook, at the time of the try, and says what it is in its headers.
    const [first] = sent.filter(({ to }) => to === "product");
    const { id } = readBody(first?.request.body ?? "");
    expect(first?.request.url).toBe("https://product.example.com/hooks");
    expect(first?.request.headers).toMatchObject({ "Content-Type": "application/json", "X-Factorify-Event": "run.waiting_for_review", "X-Factorify-Delivery": id });
    expect(verifyDelivery(product.secret, first?.request.body ?? "", first?.request.headers["X-Factorify-Signature"], new Date(T0 + 30_000))).toBe(true);
    expect(first?.request.headers["X-Factorify-Signature"]).toMatch(new RegExp(`^t=${(T0 + 30_000) / 1000},v1=[0-9a-f]{64}$`));

    // Read again, nothing is told twice.
    yield* deliverOutboundWebhooks(deps);
    yield* deliverOutboundWebhooks(deps);
    expect(sent).toHaveLength(4);
    expect(yield* deliveriesOf(product.id)).toMatchObject([
      { eventType: "run.completed", status: "delivered", attempts: 1 },
      { eventType: "run.waiting_for_review", status: "delivered", attempts: 1 },
    ]);
    expect(yield* viewOf(product.id)).toMatchObject({ enabled: true, failureCount: 0, lastStatus: "delivered", lastError: null, pendingDeliveries: 0 });
  }));

  // @spec INV-DISPATCH-123
  it.effect("is that it failed, was rejected or ran out of its workspace's budget, with why", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    yield* webhook("failures", { events: ["run.failed"] });
    const { deps, bodies } = receivers();
    yield* push("north", "broke", "refused");
    yield* push(undefined, "free");

    const broke = yield* t.take("broke");
    yield* broke.step("write");
    expect(yield* broke.finish(failed("render_failed", "The renderer gave up"))).toBe("failed");

    const refused = yield* t.take("refused");
    yield* refused.step("write");
    yield* refused.ask(review("check"));
    yield* refused.waitFor("check");
    yield* t.decide("refused", "check", "rejected", { note: "Not what was asked for" });

    // A run that passes is none of this webhook's business.
    yield* (yield* t.take("free")).finish();

    yield* execute(t.deps, "workspaces.setBudget", { workspaceId: "west", monthlyUsdCap: 1 });
    yield* push("west", "w1", "w2");
    const [spender, starved] = [yield* t.take("w1"), yield* t.take("w2")];
    yield* spender.startStep("write");
    yield* spender.finishStep("write", ok(), { costMillicents: 150_000, providerId: "p" });
    const stopped = yield* starved.startStep("write");
    expect(stopped).toMatchObject({ next: "finished", outcome: { ok: false } });
    expect(yield* starved.finish(failed(WORKSPACE_BUDGET_EXCEEDED, "The budget of the workspace is used up"))).toBe("failed");

    yield* deliverOutboundWebhooks(deps);
    expect(bodies("failures").map(({ type, data }) => ({ type, ...data }))).toEqual([
      { type: "run.failed", runId: "broke", factoryId: "fac", workspaceId: "north", title: "Title of broke", status: "failed", error: "The renderer gave up", errorSignature: "render_failed", costUsd: 0, durationMs: 0 },
      { type: "run.failed", runId: "refused", factoryId: "fac", workspaceId: "north", title: "Title of refused", status: "rejected", error: "Not what was asked for", errorSignature: null, costUsd: 0, durationMs: 0 },
      { type: "run.failed", runId: "w2", factoryId: "fac", workspaceId: "west", title: "Title of w2", status: "failed", error: "The budget of the workspace is used up", errorSignature: WORKSPACE_BUDGET_EXCEEDED, costUsd: 0, durationMs: 0 },
    ]);
  }));

  // @spec INV-DISPATCH-123
  it.effect("is nothing while there is no webhook, and nothing of what happened before the first one was there", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const { deps, sent, got } = receivers();
    yield* push("north", "before", "after");
    yield* (yield* t.take("before")).finish();
    yield* deliverOutboundWebhooks(deps);
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM outbound_webhook_cursor`).get()).toEqual({ n: 0 });

    yield* webhook("late");
    yield* deliverOutboundWebhooks(deps);
    expect(sent).toEqual([]);
    yield* (yield* t.take("after")).finish();
    yield* deliverOutboundWebhooks(deps);
    expect(got("late")).toEqual(["run.completed after"]);
  }));
});

describe("a receiver that does not answer, or not well", () => {
  // @spec INV-DISPATCH-125
  it.effect("holds up its own deliveries and nothing else: the other webhooks are told, and the runs go on", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    yield* webhook("stuck");
    yield* webhook("fine");
    const answered = yield* Deferred.make<DeliveryOutcome>();
    const { deps, got } = receivers((name) => (name === "stuck" ? Deferred.await(answered) : Effect.succeed({ ok: true, status: 200 })));
    yield* Effect.forkScoped(runOutboundWebhookDelivery(deps));

    yield* push("north", "r1", "r2", "r3");
    for (const runId of ["r1", "r2", "r3"]) {
      // The run is carried out while the receiver hangs: nothing of it waits for a delivery.
      expect(yield* (yield* t.take(runId)).finish()).toBe("passed");
      yield* pass(2000);
    }
    yield* pass(60_000);
    expect(got("fine")).toEqual(["run.completed r1", "run.completed r2", "run.completed r3"]);
    // One call is under way to the one that hangs, and no second is made beside it.
    expect(got("stuck")).toEqual(["run.completed r1"]);

    yield* Deferred.succeed(answered, { ok: true, status: 200 });
    yield* pass(2000);
    expect(got("stuck")).toEqual(["run.completed r1", "run.completed r2", "run.completed r3"]);
  }).pipe(Effect.scoped));

  // @spec INV-DISPATCH-125
  it.effect("is tried again later with the same delivery, signed anew, and what came after waits behind it", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const hook = yield* webhook("flaky");
    let down = true;
    const { deps, sent, got } = receivers(() => Effect.succeed(down ? { ok: false, status: 503, error: "The receiver answered 503", retry: true } : { ok: true, status: 200 }));
    yield* Effect.forkScoped(runOutboundWebhookDelivery(deps));
    yield* push("north", "r1", "r2");
    yield* (yield* t.take("r1")).finish();
    yield* (yield* t.take("r2")).finish();
    yield* pass(2000);
    expect(got("flaky")).toEqual(["run.completed r1"]);
    expect(yield* viewOf(hook.id)).toMatchObject({ failureCount: 1, lastStatus: "failed", lastError: "The receiver answered 503", pendingDeliveries: 2 });
    // Not before its time.
    yield* pass(26_000);
    expect(sent).toHaveLength(1);
    down = false;
    yield* pass(4000);
    expect(got("flaky")).toEqual(["run.completed r1", "run.completed r1", "run.completed r2"]);
    const [first, again] = sent.map(({ request }) => request);
    expect(again?.body).toBe(first?.body);
    expect(again?.headers["X-Factorify-Delivery"]).toBe(first?.headers["X-Factorify-Delivery"]);
    expect(again?.headers["X-Factorify-Signature"]).not.toBe(first?.headers["X-Factorify-Signature"]);
    expect(verifyDelivery(hook.secret, again?.body ?? "", again?.headers["X-Factorify-Signature"], new Date(Date.now()))).toBe(true);
    expect(yield* deliveriesOf(hook.id)).toMatchObject([
      { status: "delivered", attempts: 1 },
      { status: "delivered", attempts: 2, lastError: null },
    ]);
    expect(yield* viewOf(hook.id)).toMatchObject({ failureCount: 0, lastStatus: "delivered", pendingDeliveries: 0 });
  }).pipe(Effect.scoped));

  // @spec INV-DISPATCH-126
  it.effect("is turned off when a delivery never got through, with an alert, so that the control plane stops calling it", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const hook = yield* webhook("dead");
    const fine = yield* webhook("fine");
    const { deps, sent, emailed, got } = receivers((name) => Effect.succeed(name === "dead" ? { ok: false, error: "The receiver could not be reached (ECONNREFUSED)", retry: true } : { ok: true, status: 200 }));
    /** What the open pages were told of. */
    const rung: Array<string> = [];
    t.deps.bus.subscribe(({ type }) => rung.push(type));
    yield* push("north", "r1", "r2");
    yield* (yield* t.take("r1")).finish();
    yield* deliverOutboundWebhooks(deps);
    // A day and a bit: every try of the first delivery is used up, each at its time and none before.
    for (const seconds of RETRY_DELAYS_SEC) {
      yield* pass((seconds - 1) * 1000);
      yield* deliverOutboundWebhooks(deps);
      yield* pass(1000);
      yield* deliverOutboundWebhooks(deps);
    }
    expect(got("dead")).toHaveLength(8);
    expect(yield* viewOf(hook.id)).toMatchObject({ enabled: false, failureCount: 8, lastStatus: "failed" });
    // People are told as of anything that waits for them: in the list, on the open pages, and by email.
    expect(t.db.raw.prepare(`SELECT kind, severity, title, detail, needs_you FROM alerts WHERE kind = 'outbound_webhook_off'`).all()).toEqual([
      {
        kind: "outbound_webhook_off",
        severity: "warning",
        title: 'Outbound webhook "dead" was turned off',
        detail: `8 tries of one delivery failed (The receiver could not be reached (ECONNREFUSED)). What waits for it is kept. Turn it on again once that is put right: pnpm factorify outbound-webhooks update ${hook.id} --enabled true`,
        needs_you: 1,
      },
    ]);
    expect(emailed).toEqual(['Outbound webhook "dead" was turned off']);
    expect(rung.filter((type) => type === "notification.raised")).toHaveLength(1);
    // Nothing more is sent there, and nothing new kept for it. The other one goes on.
    yield* (yield* t.take("r2")).finish();
    yield* pass(3_600_000);
    yield* deliverOutboundWebhooks(deps);
    expect(sent.filter(({ to }) => to === "dead")).toHaveLength(8);
    expect(got("fine")).toEqual(["run.completed r1", "run.completed r2"]);
    expect(yield* viewOf(fine.id)).toMatchObject({ enabled: true, failureCount: 0 });
    expect((yield* deliveriesOf(hook.id)).map(({ status, attempts }) => [status, attempts])).toEqual([["failed", 8]]);
  }));

  // @spec INV-DISPATCH-125
  it.effect("costs one try when the sender itself breaks, and never the loop", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const hook = yield* webhook("broken");
    let breaks = true;
    const { deps, got } = receivers(() => (breaks ? Effect.die("the sender broke") : Effect.succeed({ ok: true, status: 200 })));
    yield* Effect.forkScoped(runOutboundWebhookDelivery(deps));
    yield* execute(t.deps, "outboundWebhooks.ping", { webhookId: hook.id });
    yield* pass(2000);
    yield* pass(10_000);
    expect(got("broken")).toEqual(["webhook.ping"]);
    expect(yield* deliveriesOf(hook.id)).toMatchObject([{ status: "pending", attempts: 1, lastError: "The delivery could not be sent, by a fault of the control plane" }]);
    breaks = false;
    yield* pass(30_000);
    expect(yield* deliveriesOf(hook.id)).toMatchObject([{ eventType: "webhook.ping", status: "delivered", attempts: 2 }]);
  }).pipe(Effect.scoped));

  // @spec INV-DISPATCH-126
  it.effect("is not called at all when its secret cannot be read any more: it is turned off, people are told, and nothing that waits is lost", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const hook = yield* webhook("unreadable");
    const { deps, sent, emailed, got } = receivers();
    t.db.raw.prepare(`UPDATE outbound_webhooks SET encrypted_secret = 'sealed with another key'`).run();
    yield* push("north", "r1", "r2");
    yield* (yield* t.take("r1")).finish();
    yield* (yield* t.take("r2")).finish();
    yield* deliverOutboundWebhooks(deps);
    yield* deliverOutboundWebhooks(deps);
    expect(sent).toEqual([]);
    const why = "Its signing secret cannot be read with the key that this control plane has now. Give the webhook a new secret";
    expect(yield* viewOf(hook.id)).toMatchObject({ enabled: false, lastStatus: "failed", lastError: `Turned off: ${why}`, pendingDeliveries: 2 });
    expect(yield* deliveriesOf(hook.id)).toMatchObject([{ status: "pending", attempts: 0, lastError: null }, { status: "pending", attempts: 0, lastError: null }]);
    expect(t.db.raw.prepare(`SELECT title, detail FROM alerts WHERE kind = 'outbound_webhook_off'`).all()).toEqual([
      { title: 'Outbound webhook "unreadable" was turned off', detail: `${why}. What waits for it is kept. Turn it on again once that is put right: pnpm factorify outbound-webhooks update ${hook.id} --enabled true` },
    ]);
    expect(emailed).toHaveLength(1);
    // A new secret, and on again: what waited is sent, signed with it.
    const rotated = yield* Schema.decodeUnknownEffect(Schema.Struct({ signingSecretOnce: Schema.String }))((yield* execute(t.deps, "outboundWebhooks.rotateSecret", { webhookId: hook.id })).output);
    yield* execute(t.deps, "outboundWebhooks.update", { webhookId: hook.id, enabled: true });
    yield* deliverOutboundWebhooks(deps);
    expect(got("unreadable")).toEqual(["run.completed r1", "run.completed r2"]);
    const [first] = sent;
    expect(verifyDelivery(rotated.signingSecretOnce, first?.request.body ?? "", first?.request.headers["X-Factorify-Signature"], new Date(T0))).toBe(true);
    expect(yield* viewOf(hook.id)).toMatchObject({ enabled: true, failureCount: 0, lastStatus: "delivered", lastError: null, pendingDeliveries: 0 });
  }));

  // @spec INV-DISPATCH-126
  it.effect("is turned off when it refuses one delivery after the other, so that what happens is not given up for it without a word", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const hook = yield* webhook("gone");
    const { deps, sent, emailed } = receivers(() => Effect.succeed({ ok: false, status: 404, error: "The receiver answered 404", retry: false }));
    for (let i = 0; i < 25; i += 1) yield* execute(t.deps, "outboundWebhooks.ping", { webhookId: hook.id });
    yield* deliverOutboundWebhooks(deps);
    yield* deliverOutboundWebhooks(deps);
    expect(sent).toHaveLength(20);
    expect(yield* viewOf(hook.id)).toMatchObject({ enabled: false, failureCount: 20, lastError: "Turned off: 20 tries in a row failed (The receiver answered 404)", pendingDeliveries: 5 });
    expect(emailed).toEqual(['Outbound webhook "gone" was turned off']);
  }));
});

describe("setting outbound webhooks up", () => {
  // @spec INV-DISPATCH-127
  it.effect("tells the signing secret when one is made or given a new one, and nowhere else: not in a list, not in the audit log", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const hook = yield* webhook("product", { workspaceId: "north" });
    expect(hook.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    const rotated = yield* Schema.decodeUnknownEffect(Schema.Struct({ signingSecretOnce: Schema.String }))((yield* execute(t.deps, "outboundWebhooks.rotateSecret", { webhookId: hook.id })).output);
    expect(rotated.signingSecretOnce).not.toBe(hook.secret);
    const shown = [
      yield* execute(t.deps, "outboundWebhooks.list", {}),
      yield* execute(t.deps, "outboundWebhooks.get", { webhookId: hook.id }),
      yield* execute(t.deps, "outboundWebhooks.update", { webhookId: hook.id, name: "Renamed" }),
      yield* execute(t.deps, "outboundWebhooks.ping", { webhookId: hook.id }),
      yield* execute(t.deps, "outboundWebhooks.listDeliveries", { webhookId: hook.id }),
    ].map(({ output }) => JSON.stringify(output));
    const everywhere = [...shown, JSON.stringify(t.db.raw.prepare(`SELECT * FROM audit_log`).all()), JSON.stringify(t.db.raw.prepare(`SELECT * FROM outbound_webhooks`).all())].join("\n");
    for (const secret of [hook.secret, rotated.signingSecretOnce]) expect(everywhere).not.toContain(secret);
    // Enough of it to tell which secret a receiver has, and no more.
    expect(shown[1]).toMatch(new RegExp(`"secretHint":"whse[^"0-9a-f]+${rotated.signingSecretOnce.slice(-4)}"`));
    expect(t.db.raw.prepare(`SELECT action, resource_id FROM audit_log WHERE action LIKE 'outbound_webhook.%' ORDER BY rowid`).all()).toEqual([
      { action: "outbound_webhook.created", resource_id: hook.id },
      { action: "outbound_webhook.secret_rotated", resource_id: hook.id },
      { action: "outbound_webhook.updated", resource_id: hook.id },
    ]);
  }));

  // @spec INV-DISPATCH-124
  it.effect("refuses what cannot be one, by name: an address inside, an event that there is none of, a webhook that is not there", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const make = (more: Schema.JsonObject) => execute(t.deps, "outboundWebhooks.create", { name: "x", url: "https://hooks.example.com/x", events: ["run.failed"], ...more }).pipe(Effect.flip);
    for (const url of ["http://127.0.0.1:4320/v1/health", "http://localhost:9000/hook", "http://localhost..:9000/hook", "http://[::1]/hook", "http://10.1.2.3/hook", "http://0x7f.1/hook"]) {
      const refused = yield* make({ url });
      expect([refused.code, refused.message], url).toEqual(["bad_request", expect.stringContaining("leads to this machine or a private network")]);
    }
    const metadata = yield* make({ url: "http://169.254.169.254/latest/meta-data/" });
    expect([metadata.code, metadata.message]).toEqual(["bad_request", expect.stringContaining("A webhook is never sent there")]);
    expect((yield* make({ url: "file:///etc/passwd" })).code).toBe("bad_request");
    expect((yield* make({ events: ["run.started"] })).code).toBe("bad_request");
    expect((yield* make({ events: [] })).code).toBe("bad_request");
    expect((yield* make({ name: "" })).code).toBe("bad_request");
    const elsewhere = yield* make({ workspaceId: "not a workspace!" });
    expect([elsewhere.code, elsewhere.message]).toEqual(["bad_request", expect.stringContaining('Expected "*" for every workspace, or the id of one')]);
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM outbound_webhooks`).get()).toEqual({ n: 0 });
    for (const [id, input] of [
      ["outboundWebhooks.get", {}],
      ["outboundWebhooks.update", { name: "y" }],
      ["outboundWebhooks.delete", {}],
      ["outboundWebhooks.rotateSecret", {}],
      ["outboundWebhooks.listDeliveries", {}],
      ["outboundWebhooks.ping", {}],
    ] as const) {
      expect(yield* failureCode(execute(t.deps, id, { webhookId: "owh_nobody", ...input })), id).toBe("not_found");
    }
  }));

  // @spec INV-DISPATCH-124
  it.effect("refuses a name that leads to this machine or a private network when it is set up or changed, and not only when something is sent", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    /** Where each name leads, as far as anybody knows. */
    const leads: Record<string, ReadonlyArray<string>> = { "inside.example.com": ["10.0.0.5"], "rebound.example.com": ["93.184.216.34", "127.0.0.1"], "public.example.com": ["93.184.216.34"] };
    const lookupName: NameLookup = (host, done) => {
      const addresses = leads[host];
      if (addresses === undefined) done(new Error("no such name"), []);
      else done(null, addresses.map((address) => ({ address, family: 4 })));
      return () => undefined;
    };
    const deps = { ...t.deps, webhookSender: makeWebhookSender({ allowPrivate: false, lookupName }) };
    const make = (host: string) => execute(deps, "outboundWebhooks.create", { name: host, url: `https://${host}/hook`, events: ["run.failed"] });
    for (const host of ["inside.example.com", "rebound.example.com"]) {
      const refused = yield* Effect.flip(make(host));
      expect([refused.code, refused.message], host).toEqual(["bad_request", expect.stringMatching(/^"[a-z.]+" leads to (10\.0\.0\.5|127\.0\.0\.1), which is this machine or a private network, where a webhook is not sent$/)]);
    }
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM outbound_webhooks`).get()).toEqual({ n: 0 });
    // One that leads out is made, and so is one that nobody knows at the moment: its deliveries will say.
    const made = yield* Schema.decodeUnknownEffect(Schema.Struct({ webhook: Schema.Struct({ id: Schema.String }) }))((yield* make("public.example.com")).output);
    yield* make("unknown.example.com");
    const moved = yield* Effect.flip(execute(deps, "outboundWebhooks.update", { webhookId: made.webhook.id, url: "https://inside.example.com/hook" }));
    expect(moved.message).toContain('"inside.example.com" leads to 10.0.0.5');
    expect(t.db.raw.prepare(`SELECT url FROM outbound_webhooks WHERE id = ?`).get(made.webhook.id)).toEqual({ url: "https://public.example.com/hook" });
    // A change that names no address asks nobody.
    yield* execute(deps, "outboundWebhooks.update", { webhookId: made.webhook.id, name: "Renamed" });
  }));

  // @spec INV-DISPATCH-127
  it.effect("keeps of a receiver's address only where it is in the log of what was done, since the rest of it is often a key", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    yield* execute(t.deps, "outboundWebhooks.create", { name: "Chat", url: "https://hooks.example.com/services/T000/B000/s3cr3t-t0ken?key=abc123", events: ["run.failed"] });
    const [entry] = t.db.raw.prepare(`SELECT detail_json FROM audit_log WHERE action = 'outbound_webhook.created'`).all();
    expect(String(entry?.["detail_json"])).toContain('"sentTo":"https://hooks.example.com"');
    expect(JSON.stringify(t.db.raw.prepare(`SELECT * FROM audit_log`).all())).not.toMatch(/s3cr3t|abc123|services/);
  }));

  it.effect("is told once on asking, to try the address, and not while it is off", () => Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const hook = yield* webhook("product");
    const { deps, bodies } = receivers();
    yield* execute(t.deps, "outboundWebhooks.ping", { webhookId: hook.id });
    yield* deliverOutboundWebhooks(deps);
    expect(bodies("product").map(told)).toEqual([{ type: "webhook.ping", createdAt: new Date(T0).toISOString(), data: { webhookId: hook.id, name: "product" } }]);
    yield* execute(t.deps, "outboundWebhooks.update", { webhookId: hook.id, enabled: false });
    expect(yield* failureCode(execute(t.deps, "outboundWebhooks.ping", { webhookId: hook.id }))).toBe("conflict");
    yield* execute(t.deps, "outboundWebhooks.delete", { webhookId: hook.id });
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM outbound_webhook_deliveries`).get()).toEqual({ n: 0 });
  }));
});
