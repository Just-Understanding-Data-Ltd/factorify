import { describe, expect, it } from "@effect/vitest";
import { approvalGates, factoryEvents, factoryRuns } from "@domains/factory-runs/schema";
import { createApprovalGatesFactory, createFactoryEventsFactory, insertRuns } from "@domains/factory-runs/testing";
import { ControlPlaneError, type SecretsCipher } from "@factorify/runtime";
import { openTestDb } from "@factorify/testing/testing";
import { Schema } from "effect";
import { OutboundWebhookBodySchema, OutboundWebhookCreateInputSchema, OutboundWebhookUpdateInputSchema } from "./outbound-webhook-schema";
import {
  createOutboundWebhook,
  DELIVERY_LOG_DAYS,
  deleteOutboundWebhook,
  DELIVERIES_PER_PASS,
  enqueueEveryOutboundDelivery,
  enqueueOutboundDeliveries,
  hasUnreadEvents,
  listOutboundWebhookDeliveries,
  listOutboundWebhooks,
  MAX_CONSECUTIVE_FAILURES,
  MAX_OUTBOUND_WEBHOOKS,
  nextDueDelivery,
  pingOutboundWebhook,
  pruneOutboundDeliveries,
  readOutboundWebhook,
  recordDeliveryAttempt,
  RETRY_DELAYS_SEC,
  rotateOutboundWebhookSecret,
  skipOutboundWebhookEvents,
  turnOffOutboundWebhook,
  unreadStatusEvents,
  updateOutboundWebhook,
  webhooksWithPending,
} from "./outbound-webhooks";
import { outboundWebhookCursor, outboundWebhookDeliveries, outboundWebhooks } from "./schema";

const T0 = Date.parse("2026-06-01T12:00:00.000Z");
const at = (seconds = 0) => new Date(T0 + seconds * 1000);
const iso = (seconds = 0) => at(seconds).toISOString();

/** A cipher that shows what was encrypted, so that a test can see that it was. */
const cipher: SecretsCipher = {
  encrypt: (plaintext) => `sealed(${plaintext})`,
  decrypt: (ciphertext) => /^sealed\((.*)\)$/.exec(ciphertext)?.[1] ?? null,
  maskKey: (plaintext) => `${plaintext.slice(0, 8)}...${plaintext.slice(-4)}`,
};

const readBody = Schema.decodeSync(Schema.fromJsonString(OutboundWebhookBodySchema));

const HOOK = { name: "Product", url: "https://hooks.example.com/factorify", events: ["run.waiting_for_review", "run.completed", "run.failed"] } as const;

const setup = () => {
  const { db, raw } = openTestDb(outboundWebhooks, outboundWebhookDeliveries, outboundWebhookCursor, factoryEvents, factoryRuns, approvalGates);
  let events = 0;
  /** A webhook, which a test fails without. */
  const create = (input: Partial<Parameters<typeof createOutboundWebhook>[2]> = {}, allowPrivate = false) => {
    const made = createOutboundWebhook(db, cipher, { ...HOOK, ...input }, { allowPrivate, at: iso() });
    if (made instanceof ControlPlaneError) throw made;
    return { ...made.webhook, secret: made.signingSecretOnce };
  };
  /** A run changed its status, as the control plane writes it down. */
  const moved = (runId: string, eventType: string, payload: object, seconds = 0) => {
    events += 1;
    db.insert(factoryEvents)
      .values(createFactoryEventsFactory({ event_id: `evt_${events}`, run_id: runId, factory_id: "f1", event_type: eventType, occurred_at: iso(seconds), payload_json: JSON.stringify(payload) }))
      .run();
    return `evt_${events}`;
  };
  const deliveries = () => db.select().from(outboundWebhookDeliveries).orderBy(outboundWebhookDeliveries.event_seq, outboundWebhookDeliveries.id).all();
  const bodies = () => deliveries().map(({ webhook_id, body_json }) => ({ webhook: webhook_id, ...readBody(body_json) }));
  const listed = (webhookId: string) => {
    const list = listOutboundWebhookDeliveries(db, webhookId, 50);
    return list instanceof ControlPlaneError ? [] : list;
  };
  const view = (webhookId: string) => {
    const read = readOutboundWebhook(db, webhookId);
    if (read instanceof ControlPlaneError) throw read;
    return read;
  };
  return { db, raw, create, moved, deliveries, bodies, listed, view };
};

const codeOf = (answer: object): string => (answer instanceof ControlPlaneError ? `${answer.code}: ${answer.message}` : "accepted");

describe("setting an outbound webhook up", () => {
  // @spec INV-DISPATCH-127
  it("tells its signing secret once, keeps it encrypted, and shows only a hint of it from then on", () => {
    const { db, create } = setup();
    const hook = create({ workspaceId: "north", workbenchUrl: "https://factory.example.com/" });
    expect(hook.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    const row = db.select().from(outboundWebhooks).get();
    expect(row).toMatchObject({ encrypted_secret: `sealed(${hook.secret})`, secret_hint: `${hook.secret.slice(0, 8)}...${hook.secret.slice(-4)}`, workspace_id: "north", workbench_url: "https://factory.example.com" });
    const shown = [listOutboundWebhooks(db), readOutboundWebhook(db, hook.id), updateOutboundWebhook(db, hook.id, { name: "Renamed" }, { allowPrivate: false, at: iso(1) })];
    for (const what of shown) {
      expect(JSON.stringify(what)).not.toContain(hook.secret);
      expect(JSON.stringify(what)).not.toContain("sealed(");
      expect(JSON.stringify(what)).toContain(hook.secret.slice(-4));
    }
    expect(Object.keys(listOutboundWebhooks(db)[0] ?? {})).not.toContain("secret");
  });

  it("is told of every run unless a workspace is named, and keeps each event once", () => {
    const { create } = setup();
    expect(create()).toMatchObject({ workspaceId: "*", enabled: true, failureCount: 0, lastStatus: null, pendingDeliveries: 0, workbenchUrl: null });
    expect(create({ workspaceId: "*" }).workspaceId).toBe("*");
    expect(create({ workspaceId: "north", events: ["run.failed", "run.failed", "run.completed"], enabled: false })).toMatchObject({ workspaceId: "north", events: ["run.failed", "run.completed"], enabled: false });
  });

  // @spec INV-DISPATCH-124
  it("refuses an address that leads to this machine or a private network, unless that is allowed", () => {
    const { db } = setup();
    const made = (url: string, allowPrivate = false) => codeOf(createOutboundWebhook(db, cipher, { ...HOOK, url }, { allowPrivate, at: iso() }));
    for (const url of ["http://127.0.0.1:4320/v1/health", "http://localhost/hook", "http://localhost../hook", "http://[::ffff:10.0.0.1]/hook", "http://2130706433/hook"]) {
      expect(made(url), url).toContain("bad_request: ");
      expect(made(url), url).toContain("leads to this machine or a private network");
      expect(made(url, true), url).toBe("accepted");
    }
    // Where a cloud tells a machine about itself is no receiver, whatever is allowed.
    for (const allowed of [false, true]) expect(made("http://169.254.169.254/latest/meta-data/", allowed)).toContain("A webhook is never sent there");
    expect(made("ftp://example.com/hook")).toBe("bad_request: A webhook is sent over http or https, not ftp");
    expect(made("https://user:hunter2@example.com/hook")).not.toContain("hunter2");
    expect(listOutboundWebhooks(db)).toHaveLength(5);
  });

  it("refuses one without an event, with a workbench address that is none, and more than there may be", () => {
    const { db, create } = setup();
    const made = (input: Partial<Parameters<typeof createOutboundWebhook>[2]>) => codeOf(createOutboundWebhook(db, cipher, { ...HOOK, ...input }, { allowPrivate: false, at: iso() }));
    expect(made({ events: [] })).toBe("bad_request: Name at least one event for the webhook to be told of");
    expect(made({ workbenchUrl: "factory" })).toContain('bad_request: "factory" is no address');
    expect(made({ workbenchUrl: "ftp://factory.example.com" })).toBe("bad_request: The address of the workbench begins with http:// or https://");
    expect(made({ workbenchUrl: "https://me:pw@factory.example.com" })).not.toContain("pw@");
    for (let i = 0; i < MAX_OUTBOUND_WEBHOOKS; i += 1) create({ name: `Hook ${i}` });
    expect(made({})).toContain(`conflict: There are ${MAX_OUTBOUND_WEBHOOKS} outbound webhooks already`);
  });

  it("changes what is named and leaves the rest, checks a new address like the first, and knows when there is none", () => {
    const { db, create, view } = setup();
    const hook = create({ workspaceId: "north", workbenchUrl: "https://factory.example.com" });
    const change = (patch: Parameters<typeof updateOutboundWebhook>[2], allowPrivate = false) => updateOutboundWebhook(db, hook.id, patch, { allowPrivate, at: iso(5) });
    expect(change({ name: " Renamed " })).toMatchObject({ name: "Renamed", url: HOOK.url, workspaceId: "north", events: [...HOOK.events], workbenchUrl: "https://factory.example.com", updatedAt: iso(5) });
    expect(change({ events: ["run.failed"], workspaceId: "*", workbenchUrl: null, enabled: false })).toMatchObject({ events: ["run.failed"], workspaceId: "*", workbenchUrl: null, enabled: false });
    expect(codeOf(change({ url: "http://192.168.1.1/hook" }))).toContain("leads to this machine or a private network");
    expect(codeOf(change({ events: [] }))).toContain("Name at least one event");
    expect(view(hook.id).url).toBe(HOOK.url);
    expect(change({ url: "http://192.168.1.1/hook" }, true)).toMatchObject({ url: "http://192.168.1.1/hook" });
    expect(codeOf(updateOutboundWebhook(db, "owh_nobody", { name: "x" }, { allowPrivate: false, at: iso() }))).toBe('not_found: There is no outbound webhook "owh_nobody"');
    expect(codeOf(readOutboundWebhook(db, "owh_nobody"))).toContain("not_found");
    expect(codeOf(listOutboundWebhookDeliveries(db, "owh_nobody", 5))).toContain("not_found");
    expect(codeOf(pingOutboundWebhook(db, "owh_nobody", iso()))).toContain("not_found");
    expect(codeOf(rotateOutboundWebhookSecret(db, cipher, "owh_nobody", iso()))).toContain("not_found");
  });

  it("is not changed, and not said to be, by a change that names nothing, as one whose fields have names that are not known", () => {
    const { db, create, view } = setup();
    const hook = create();
    expect(codeOf(updateOutboundWebhook(db, hook.id, {}, { allowPrivate: false, at: iso(5) }))).toBe("bad_request: Name at least one of name, url, events, workspaceId, workbenchUrl and enabled to change");
    expect(view(hook.id).updatedAt).toBe(iso());
    // Null is something to say of the workbench's address: that there is none any more.
    expect(updateOutboundWebhook(db, hook.id, { workbenchUrl: null }, { allowPrivate: false, at: iso(5) })).toMatchObject({ workbenchUrl: null, updatedAt: iso(5) });
  });

  it("has a name that is one without the spaces around it, and says what is wrong with an address that is empty", () => {
    const made = Schema.decodeUnknownExit(OutboundWebhookCreateInputSchema);
    const changed = Schema.decodeUnknownExit(OutboundWebhookUpdateInputSchema);
    expect(made({ ...HOOK, name: "   " })._tag).toBe("Failure");
    expect(changed({ name: " " })._tag).toBe("Failure");
    expect(made({ ...HOOK, name: ` ${"n".repeat(120)} ` })._tag).toBe("Success");
    expect(made({ ...HOOK, name: "n".repeat(121) })._tag).toBe("Failure");
    expect(String(made({ ...HOOK, url: "" }))).toContain("Expected an address of 1 to 2048 characters");
  });

  // @spec INV-DISPATCH-127
  it("gets a new secret, which is told once and signs from then on", () => {
    const { db, create } = setup();
    const hook = create();
    pingOutboundWebhook(db, hook.id, iso());
    expect(nextDueDelivery(db, cipher, hook.id, iso())?.secret).toBe(hook.secret);
    const rotated = rotateOutboundWebhookSecret(db, cipher, hook.id, iso(9));
    if (rotated instanceof ControlPlaneError) throw rotated;
    expect(rotated.signingSecretOnce).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(rotated.signingSecretOnce).not.toBe(hook.secret);
    expect(rotated.webhook.secretHint).toBe(cipher.maskKey(rotated.signingSecretOnce));
    expect(JSON.stringify(rotated.webhook)).not.toContain(rotated.signingSecretOnce);
    expect(nextDueDelivery(db, cipher, hook.id, iso(9))?.secret).toBe(rotated.signingSecretOnce);
  });

  it("is deleted with what it was sent, and says whether there was one", () => {
    const { db, create, deliveries } = setup();
    const [gone, stays] = [create(), create({ name: "Other" })];
    pingOutboundWebhook(db, gone.id, iso());
    pingOutboundWebhook(db, stays.id, iso());
    expect(deleteOutboundWebhook(db, gone.id)).toBe(true);
    expect(deleteOutboundWebhook(db, gone.id)).toBe(false);
    expect(deliveries().map(({ webhook_id }) => webhook_id)).toEqual([stays.id]);
  });
});

describe("what a webhook is told of", () => {
  const RUN = { id: "r1", factory_id: "films", workspace_id: "north", title: "A film", cost_millicents: 123_456, created_at: iso(-90), current_stage: "check", last_error: null };

  // @spec INV-DISPATCH-123
  it("is each run that waits for a review, passed or ended otherwise, once, with what the event says of it", () => {
    const { db, create, moved, bodies } = setup();
    const hook = create({ workbenchUrl: "https://factory.example.com" });
    insertRuns(db, RUN, { ...RUN, id: "r2", workspace_id: null, title: "Another", cost_millicents: 0, last_error: "It broke" });
    db.insert(approvalGates).values(createApprovalGatesFactory({ id: "apr_1", run_id: "r1", factory_id: "films", gate_id: "check", mode: "needs_human_approve", status: "pending", created_at: iso(1) })).run();
    moved("r1", "run_claimed", { toStatus: "running" });
    const held = moved("r1", "run_transitioned", { fromStatus: "running", toStatus: "waiting-human-review", kind: "hold" }, 1);
    moved("r1", "run_transitioned", { fromStatus: "waiting-human-review", toStatus: "queued" }, 2);
    const passed = moved("r1", "run_passed", { toStatus: "passed" }, 30);
    const failed = moved("r2", "run_failed", { toStatus: "failed", errorSignature: "workspace_budget_exceeded", errorMessage: "The budget is used up" }, 31);
    moved("r2", "run_stage_completed", { toStatus: "failed" }, 32);

    expect(hasUnreadEvents(db)).toBe(true);
    expect(enqueueOutboundDeliveries(db, at(40))).toBe(3);
    expect(hasUnreadEvents(db)).toBe(false);
    const about = { runId: "r1", factoryId: "films", workspaceId: "north", title: "A film" };
    const ids = db.select().from(outboundWebhookDeliveries).orderBy(outboundWebhookDeliveries.event_seq).all().map(({ id }) => id);
    expect(ids).toEqual([expect.stringMatching(/^owd_[0-9a-f]{16}$/), expect.stringMatching(/^owd_/), expect.stringMatching(/^owd_/)]);
    expect(new Set(ids).size).toBe(3);
    const [first = "", second = "", third = ""] = ids;
    expect(bodies()).toEqual([
      {
        webhook: hook.id,
        id: first,
        type: "run.waiting_for_review",
        createdAt: iso(1),
        data: { ...about, approvalId: "apr_1", reviewName: "check", reviewUrl: "https://factory.example.com/annotate/r1?entry=check" },
      },
      { webhook: hook.id, id: second, type: "run.completed", createdAt: iso(30), data: { ...about, status: "passed", costUsd: 1.23456, durationMs: 120_000 } },
      {
        webhook: hook.id,
        id: third,
        type: "run.failed",
        createdAt: iso(31),
        data: { runId: "r2", factoryId: "films", workspaceId: null, title: "Another", status: "failed", error: "The budget is used up", errorSignature: "workspace_budget_exceeded", costUsd: 0, durationMs: 121_000 },
      },
    ]);
    expect(db.select().from(outboundWebhookDeliveries).all().map(({ event_id, status, attempts, next_attempt_at }) => [event_id, status, attempts, next_attempt_at])).toEqual([
      [held, "pending", 0, iso(40)],
      [passed, "pending", 0, iso(40)],
      [failed, "pending", 0, iso(40)],
    ]);
    // Read again, also after the place in the log was lost: nothing is told twice.
    expect(enqueueOutboundDeliveries(db, at(41))).toBe(0);
    db.delete(outboundWebhookCursor).run();
    db.insert(outboundWebhookCursor).values({ name: "factory_events", event_seq: 0 }).run();
    expect(enqueueOutboundDeliveries(db, at(42))).toBe(0);
    expect(bodies()).toHaveLength(3);
  });

  // @spec INV-DISPATCH-123
  it("is every end but passing as run.failed, with how it ended", () => {
    const { db, create, moved, bodies } = setup();
    create({ events: ["run.failed"] });
    insertRuns(db, { ...RUN, last_error: "Kept on the run" });
    const ends = [
      ["run_failed", { toStatus: "failed" }],
      ["run_dead_lettered", { toStatus: "failed", reason: "attempts_exhausted" }],
      ["run_rejected", { toStatus: "rejected", reason: "Not good enough" }],
      ["run_cancelled", { toStatus: "cancelled", reason: "cancel_requested" }],
      ["run_terminated", { toStatus: "terminated" }],
      ["run_timed_out", { toStatus: "timed_out", errorMessage: "It took too long" }],
      ["run_passed", { toStatus: "passed" }],
      ["run_transitioned", { toStatus: "waiting-human-review" }],
      ["run_transitioned", { toStatus: "sleeping" }],
      ["run_reset", { toStatus: "queued" }],
    ] as const;
    for (const [type, payload] of ends) moved("r1", type, payload);
    enqueueOutboundDeliveries(db, at(1));
    expect(bodies().map(({ type, data }) => [type, data.status, data.error])).toEqual([
      ["run.failed", "failed", "Kept on the run"],
      ["run.failed", "failed", "attempts_exhausted"],
      ["run.failed", "rejected", "Not good enough"],
      ["run.failed", "cancelled", "cancel_requested"],
      ["run.failed", "terminated", "Kept on the run"],
      ["run.failed", "timed_out", "It took too long"],
    ]);
  });

  // @spec INV-DISPATCH-123
  it("is only the runs of its workspace, only the events that it asked for, and nothing while it is off", () => {
    const { db, create, moved, bodies } = setup();
    const [all, north, south, failures, off] = [
      create({ name: "all" }),
      create({ name: "north", workspaceId: "north" }),
      create({ name: "south", workspaceId: "south" }),
      create({ name: "failures", events: ["run.failed"] }),
      create({ name: "off", enabled: false }),
    ];
    insertRuns(db, RUN, { ...RUN, id: "s1", workspace_id: "south" }, { ...RUN, id: "free", workspace_id: null });
    for (const runId of ["r1", "s1", "free"]) moved(runId, "run_passed", { toStatus: "passed" });
    moved("free", "run_failed", { toStatus: "failed" }, 1);
    enqueueOutboundDeliveries(db, at(2));
    const got = (webhookId: string) => bodies().filter(({ webhook }) => webhook === webhookId).map(({ type, data }) => `${type} ${data.runId}`);
    expect(got(all.id)).toEqual(["run.completed r1", "run.completed s1", "run.completed free", "run.failed free"]);
    expect(got(north.id)).toEqual(["run.completed r1"]);
    expect(got(south.id)).toEqual(["run.completed s1"]);
    expect(got(failures.id)).toEqual(["run.failed free"]);
    expect(got(off.id)).toEqual([]);
  });

  // @spec INV-DISPATCH-123
  it("is nothing from before it was there, from while every webhook was off, or older than a day", () => {
    const { db, create, moved, bodies } = setup();
    insertRuns(db, RUN);
    moved("r1", "run_passed", { toStatus: "passed" });
    // Nobody to tell: nothing is read, and nothing written.
    expect(hasUnreadEvents(db)).toBe(false);
    expect(enqueueOutboundDeliveries(db, at(1))).toBe(0);
    expect(db.select().from(outboundWebhookCursor).all()).toEqual([]);

    const hook = create();
    expect(enqueueOutboundDeliveries(db, at(2))).toBe(0);
    moved("r1", "run_failed", { toStatus: "failed" }, 3);
    expect(enqueueOutboundDeliveries(db, at(4))).toBe(1);

    updateOutboundWebhook(db, hook.id, { enabled: false }, { allowPrivate: false, at: iso(5) });
    moved("r1", "run_cancelled", { toStatus: "cancelled" }, 6);
    expect(enqueueOutboundDeliveries(db, at(7))).toBe(0);
    updateOutboundWebhook(db, hook.id, { enabled: true }, { allowPrivate: false, at: iso(8) });
    expect(enqueueOutboundDeliveries(db, at(9))).toBe(0);

    // The control plane stood still for two days: what it finds on its way back is no news.
    moved("r1", "run_timed_out", { toStatus: "timed_out" }, 10);
    moved("r1", "run_passed", { toStatus: "passed" }, 2 * 86_400);
    expect(enqueueOutboundDeliveries(db, at(2 * 86_400 + 1))).toBe(1);
    expect(bodies().map(({ type, createdAt }) => [type, createdAt])).toEqual([
      ["run.failed", iso(3)],
      ["run.completed", iso(2 * 86_400)],
    ]);
  });

  // @spec INV-DISPATCH-123
  it("is nothing from before it was made or turned on again, though others were told all the while and the log was not read that far yet", () => {
    const { db, create, moved, bodies } = setup();
    const first = create({ name: "first" });
    const back = create({ name: "back" });
    updateOutboundWebhook(db, back.id, { enabled: false }, { allowPrivate: false, at: iso(1) });
    insertRuns(db, RUN);
    // The log is read every few seconds: this happened since the last time.
    moved("r1", "run_failed", { toStatus: "failed" }, 2);
    const late = create({ name: "late" });
    updateOutboundWebhook(db, back.id, { enabled: true }, { allowPrivate: false, at: iso(3) });
    moved("r1", "run_passed", { toStatus: "passed" }, 4);
    enqueueOutboundDeliveries(db, at(5));
    const got = (webhookId: string) => bodies().filter(({ webhook }) => webhook === webhookId).map(({ type }) => type);
    expect(got(first.id)).toEqual(["run.failed", "run.completed"]);
    expect(got(late.id)).toEqual(["run.completed"]);
    expect(got(back.id)).toEqual(["run.completed"]);
  });

  // @spec INV-DISPATCH-123
  it("is given up while it waits when the webhook is given another workspace or other events, so that nobody is told what is not theirs", () => {
    const { db, create, moved, listed } = setup();
    const hook = create({ workspaceId: "north" });
    insertRuns(db, RUN, { ...RUN, id: "n2" }, { ...RUN, id: "s1", workspace_id: "south" });
    moved("r1", "run_passed", { toStatus: "passed" }, 1);
    moved("n2", "run_failed", { toStatus: "failed" }, 2);
    enqueueOutboundDeliveries(db, at(3));
    pingOutboundWebhook(db, hook.id, iso(4));
    const change = (patch: Parameters<typeof updateOutboundWebhook>[2]) => updateOutboundWebhook(db, hook.id, patch, { allowPrivate: false, at: iso(9) });
    const waiting = () => listed(hook.id).map(({ eventType, runId, status }) => [eventType, runId, status]).reverse();
    // Another name or address is the same webhook, to whom the same is owed.
    change({ name: "Renamed", url: "https://elsewhere.example.com/hook" });
    expect(waiting()).toEqual([["run.completed", "r1", "pending"], ["run.failed", "n2", "pending"], ["webhook.ping", null, "pending"]]);
    change({ events: ["run.failed"] });
    expect(waiting()).toEqual([["run.completed", "r1", "failed"], ["run.failed", "n2", "pending"], ["webhook.ping", null, "pending"]]);
    expect(listed(hook.id).find(({ runId }) => runId === "r1")).toMatchObject({ lastError: "The webhook was changed before this was sent, and is no longer told of it", nextAttemptAt: null, finishedAt: iso(9), attempts: 0 });
    // What north's run did is not for whoever listens for south.
    change({ workspaceId: "south" });
    expect(waiting()).toEqual([["run.completed", "r1", "failed"], ["run.failed", "n2", "failed"], ["webhook.ping", null, "pending"]]);
    expect(nextDueDelivery(db, cipher, hook.id, iso(10))).toMatchObject({ eventType: "webhook.ping" });
    // Told of every workspace, it is owed what waits, whatever that is of.
    moved("s1", "run_failed", { toStatus: "failed" }, 11);
    enqueueOutboundDeliveries(db, at(12));
    change({ workspaceId: "*" });
    expect(waiting().at(-1)).toEqual(["run.failed", "s1", "pending"]);
  });

  it("carries no more of a run's title, and of why it failed, than a webhook needs", () => {
    const { db, create, moved, bodies, deliveries } = setup();
    create();
    insertRuns(db, { ...RUN, title: "T".repeat(5000) });
    moved("r1", "run_failed", { toStatus: "failed", errorMessage: "E".repeat(50_000), errorSignature: "S".repeat(900) });
    enqueueOutboundDeliveries(db, at(1));
    const data = bodies()[0]?.data ?? {};
    expect([data["title"], data["error"], data["errorSignature"]].map((text) => String(text).length)).toEqual([300, 2000, 300]);
    expect(String(data["error"]).slice(-3)).toBe("EE…");
    expect(Buffer.byteLength(deliveries()[0]?.body_json ?? "")).toBeLessThan(4096);
  });

  it("is read from where the log was read to, and not from among every event of its kinds that there ever was", () => {
    const { db, raw } = setup();
    const { sql: text, params } = unreadStatusEvents(db, 7).toSQL();
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...params.map(String)).map((row) => String(row["detail"]));
    expect(plan).toEqual(["SEARCH factory_events USING INTEGER PRIMARY KEY (rowid>?)"]);
  });

  // @spec INV-DISPATCH-123
  it("is all read before the work of another control plane is brought in, however much there is, where one pass takes a part", () => {
    const filled = () => {
      const made = setup();
      made.create();
      insertRuns(made.db, RUN);
      for (let i = 0; i < 1100; i += 1) made.moved("r1", i % 2 === 0 ? "run_failed" : "run_passed", { toStatus: i % 2 === 0 ? "failed" : "passed" });
      return made;
    };
    const one = filled();
    expect(enqueueOutboundDeliveries(one.db, at(1))).toBe(500);
    expect(hasUnreadEvents(one.db)).toBe(true);
    const all = filled();
    expect(enqueueEveryOutboundDelivery(all.db, at(1))).toBe(1100);
    expect(hasUnreadEvents(all.db)).toBe(false);
    // What arrives then is passed over, and nothing of ours was.
    skipOutboundWebhookEvents(all.db);
    expect(all.deliveries()).toHaveLength(1100);
  });

  // @spec INV-DISPATCH-125
  it("is written a part at a time when many webhooks hear of many runs, each event to all of them or to none yet, so that one pass holds nobody up for long", () => {
    const { db, create, moved, deliveries } = setup();
    const hooks = Array.from({ length: 40 }, (_, i) => create({ name: `Hook ${i}` }).id);
    insertRuns(db, RUN);
    for (let i = 0; i < 60; i += 1) moved("r1", "run_failed", { toStatus: "failed" });
    const told = () => new Map(hooks.map((id) => [id, deliveries().filter(({ webhook_id }) => webhook_id === id).length]));

    // 40 webhooks and 60 events are 2,400 deliveries: a pass stops after the event that fills it.
    expect(enqueueOutboundDeliveries(db, at(1))).toBe(DELIVERIES_PER_PASS);
    expect(new Set(told().values())).toEqual(new Set([DELIVERIES_PER_PASS / 40]));
    expect(hasUnreadEvents(db)).toBe(true);
    expect(enqueueOutboundDeliveries(db, at(2))).toBe(DELIVERIES_PER_PASS);
    expect(enqueueOutboundDeliveries(db, at(3))).toBe(400);
    expect(hasUnreadEvents(db)).toBe(false);
    // Nothing twice, and nothing left out.
    expect(enqueueOutboundDeliveries(db, at(4))).toBe(0);
    expect(new Set(told().values())).toEqual(new Set([60]));
    expect(webhooksWithPending(db)).toHaveLength(40);
  });

  // @spec INV-DISPATCH-123
  it("is nothing of the events that came with the work of another control plane, and of a run that is gone", () => {
    const { db, create, moved, bodies } = setup();
    create();
    insertRuns(db, RUN);
    moved("r1", "run_passed", { toStatus: "passed" });
    moved("gone", "run_passed", { toStatus: "passed" });
    skipOutboundWebhookEvents(db);
    moved("gone", "run_failed", { toStatus: "failed" });
    expect(enqueueOutboundDeliveries(db, at(1))).toBe(0);
    expect(bodies()).toEqual([]);
    // A log that was put back from a copy is shorter than what was read: it is read from its end.
    db.insert(outboundWebhookCursor).values({ name: "factory_events", event_seq: 99 }).onConflictDoUpdate({ target: outboundWebhookCursor.name, set: { event_seq: 99 } }).run();
    expect(enqueueOutboundDeliveries(db, at(2))).toBe(0);
    moved("r1", "run_failed", { toStatus: "failed" }, 3);
    expect(enqueueOutboundDeliveries(db, at(4))).toBe(1);
  });

  it("names the review by the step that the run is at when its gate is gone, with a path when it has no workbench address", () => {
    const { db, create, moved, bodies } = setup();
    create();
    insertRuns(db, { ...RUN, id: "odd id", current_stage: "final check" });
    moved("odd id", "run_transitioned", { toStatus: "waiting-human-review" });
    enqueueOutboundDeliveries(db, at(1));
    expect(bodies()[0]?.data).toMatchObject({ approvalId: null, reviewName: "final check", reviewUrl: "/annotate/odd%20id?entry=final%20check" });
  });
});

describe("the deliveries of a webhook", () => {
  /** A webhook with this many pings waiting, the first made first. */
  const withPings = (count: number) => {
    const made = setup();
    const hook = made.create();
    const ids: Array<string> = [];
    for (let i = 0; i < count; i += 1) {
      const ping = pingOutboundWebhook(made.db, hook.id, iso(i));
      if (!(ping instanceof ControlPlaneError)) ids.push(ping.id);
    }
    return { ...made, hook, ids };
  };
  const RETRY = { ok: false, error: "The receiver answered 503", status: 503, retry: true } as const;

  // @spec INV-DISPATCH-125
  it("go out in the order of the events, one at a time: what comes later waits for what is first", () => {
    const { db, hook, ids } = withPings(3);
    const [first = "", second = "", third = ""] = ids;
    expect(webhooksWithPending(db)).toEqual([hook.id]);
    expect(nextDueDelivery(db, cipher, hook.id, iso(10))).toMatchObject({ id: first, url: HOOK.url, eventType: "webhook.ping", attempts: 0, secret: hook.secret });
    // The first did not get through: the second is due, and waits all the same.
    expect(recordDeliveryAttempt(db, first, RETRY, at(10))).toMatchObject({ over: false });
    expect(nextDueDelivery(db, cipher, hook.id, iso(11))).toBeUndefined();
    expect(nextDueDelivery(db, cipher, hook.id, iso(10 + 30))).toMatchObject({ id: first, attempts: 1 });
    expect(recordDeliveryAttempt(db, first, { ok: true, status: 204 }, at(40))).toMatchObject({ over: true });
    expect(nextDueDelivery(db, cipher, hook.id, iso(40))?.id).toBe(second);
    recordDeliveryAttempt(db, second, { ok: true, status: 200 }, at(41));
    expect(nextDueDelivery(db, cipher, hook.id, iso(41))?.id).toBe(third);
    recordDeliveryAttempt(db, third, { ok: true, status: 200 }, at(42));
    expect(nextDueDelivery(db, cipher, hook.id, iso(43))).toBeUndefined();
    expect(webhooksWithPending(db)).toEqual([]);
  });

  // @spec INV-DISPATCH-125
  it("are tried again after a longer wait each time, and the webhook says how the last try went", () => {
    const { db, hook, ids, listed, view } = withPings(1);
    const [id = ""] = ids;
    let now = 100;
    const waits: Array<number> = [];
    for (let attempt = 1; attempt <= RETRY_DELAYS_SEC.length; attempt += 1) {
      expect(recordDeliveryAttempt(db, id, { ...RETRY, error: `Try ${attempt} failed` }, at(now))).toMatchObject({ over: false });
      const [delivery] = listed(hook.id);
      waits.push((Date.parse(delivery?.nextAttemptAt ?? "") - at(now).getTime()) / 1000);
      expect(delivery).toMatchObject({ status: "pending", attempts: attempt, responseStatus: 503, lastError: `Try ${attempt} failed`, finishedAt: null });
      expect(view(hook.id)).toMatchObject({ enabled: true, failureCount: attempt, lastStatus: "failed", lastError: `Try ${attempt} failed`, lastAttemptAt: iso(now), lastSuccessAt: null, pendingDeliveries: 1 });
      now += waits.at(-1) ?? 0;
    }
    expect(waits).toEqual([30, 120, 600, 1800, 7200, 21_600, 43_200]);
    // One that gets through puts it right.
    expect(recordDeliveryAttempt(db, id, { ok: true, status: 200 }, at(now))).toMatchObject({ over: true });
    expect(listed(hook.id)[0]).toMatchObject({ status: "delivered", attempts: 8, responseStatus: 200, lastError: null, nextAttemptAt: null, finishedAt: iso(now) });
    expect(view(hook.id)).toMatchObject({ failureCount: 0, lastStatus: "delivered", lastError: null, lastSuccessAt: iso(now), pendingDeliveries: 0 });
  });

  // @spec INV-DISPATCH-126
  it("are given up after the last try, and a webhook that never answered is turned off with what waits for it kept, and an alert", () => {
    const { db, hook, ids, listed, view } = withPings(2);
    const [first = "", second = ""] = ids;
    for (let attempt = 1; attempt <= RETRY_DELAYS_SEC.length; attempt += 1) expect(recordDeliveryAttempt(db, first, RETRY, at(attempt))).toMatchObject({ over: false });
    expect(view(hook.id).enabled).toBe(true);
    expect(recordDeliveryAttempt(db, first, RETRY, at(99))).toMatchObject({ over: true });
    expect(listed(hook.id).map(({ id, status, attempts }) => [id, status, attempts])).toEqual([
      [second, "pending", 0],
      [first, "failed", 8],
    ]);
    expect(view(hook.id)).toMatchObject({
      enabled: false,
      failureCount: 8,
      lastStatus: "failed",
      lastError: "Turned off: 8 tries of one delivery failed (The receiver answered 503)",
      pendingDeliveries: 1,
    });
    // Nothing is sent while it is off. Turned on again, it goes on with what waited, and begins to count afresh.
    expect(nextDueDelivery(db, cipher, hook.id, iso(100))).toBeUndefined();
    expect(webhooksWithPending(db)).toEqual([]);
    updateOutboundWebhook(db, hook.id, { enabled: true }, { allowPrivate: false, at: iso(101) });
    expect(view(hook.id)).toMatchObject({ enabled: true, failureCount: 0, lastStatus: null, lastError: null, pendingDeliveries: 1 });
    expect(nextDueDelivery(db, cipher, hook.id, iso(101))?.id).toBe(second);
  });

  // @spec INV-DISPATCH-126
  it("say whom to tell when their webhook is turned off, once, and with why", () => {
    const { db, hook, ids } = withPings(1);
    const [first = ""] = ids;
    for (let attempt = 1; attempt <= RETRY_DELAYS_SEC.length; attempt += 1) expect(recordDeliveryAttempt(db, first, RETRY, at(attempt)).turnedOff).toBeUndefined();
    expect(recordDeliveryAttempt(db, first, RETRY, at(99))).toEqual({
      over: true,
      turnedOff: { webhookId: hook.id, name: "Product", detail: `8 tries of one delivery failed (The receiver answered 503). What waits for it is kept. Turn it on again once that is put right: pnpm factorify outbound-webhooks update ${hook.id} --enabled true` },
    });
  });

  // @spec INV-DISPATCH-126
  it("are not given up one after the other for good when the receiver refuses each: after twenty refusals in a row the webhook is turned off, with the rest kept", () => {
    const { db, hook, ids, view, listed } = withPings(MAX_CONSECUTIVE_FAILURES + 5);
    const GONE = { ok: false, status: 404, error: "The receiver answered 404", retry: false } as const;
    expect(MAX_CONSECUTIVE_FAILURES).toBe(20);
    for (const id of ids.slice(0, MAX_CONSECUTIVE_FAILURES - 1)) expect(recordDeliveryAttempt(db, id, GONE, at(1))).toEqual({ over: true, turnedOff: undefined });
    expect(view(hook.id)).toMatchObject({ enabled: true, failureCount: 19 });
    expect(recordDeliveryAttempt(db, ids[MAX_CONSECUTIVE_FAILURES - 1] ?? "", GONE, at(2))).toEqual({
      over: true,
      turnedOff: { webhookId: hook.id, name: "Product", detail: `20 tries in a row failed (The receiver answered 404). What waits for it is kept. Turn it on again once that is put right: pnpm factorify outbound-webhooks update ${hook.id} --enabled true` },
    });
    expect(view(hook.id)).toMatchObject({ enabled: false, failureCount: 20, lastError: "Turned off: 20 tries in a row failed (The receiver answered 404)", pendingDeliveries: 5 });
    expect(listed(hook.id).filter(({ status }) => status === "pending")).toHaveLength(5);
    expect(nextDueDelivery(db, cipher, hook.id, iso(3))).toBeUndefined();
    // One that gets through in between begins the count again.
    const again = withPings(MAX_CONSECUTIVE_FAILURES + 1);
    for (const id of again.ids.slice(0, MAX_CONSECUTIVE_FAILURES - 1)) recordDeliveryAttempt(again.db, id, GONE, at(1));
    recordDeliveryAttempt(again.db, again.ids[MAX_CONSECUTIVE_FAILURES - 1] ?? "", { ok: true, status: 200 }, at(2));
    expect(recordDeliveryAttempt(again.db, again.ids[MAX_CONSECUTIVE_FAILURES] ?? "", GONE, at(3))).toEqual({ over: true, turnedOff: undefined });
    expect(again.view(again.hook.id)).toMatchObject({ enabled: true, failureCount: 1 });
  });

  // @spec INV-DISPATCH-126
  it("all wait when their webhook is turned off because nothing can be sent, and none is given up", () => {
    const { db, hook, view, listed } = withPings(3);
    expect(turnOffOutboundWebhook(db, hook.id, "Its signing secret cannot be read", iso(5))).toEqual({
      webhookId: hook.id,
      name: "Product",
      detail: `Its signing secret cannot be read. What waits for it is kept. Turn it on again once that is put right: pnpm factorify outbound-webhooks update ${hook.id} --enabled true`,
    });
    expect(view(hook.id)).toMatchObject({ enabled: false, lastStatus: "failed", lastError: "Turned off: Its signing secret cannot be read", lastAttemptAt: iso(5), pendingDeliveries: 3 });
    expect(listed(hook.id).map(({ status, attempts }) => [status, attempts])).toEqual([["pending", 0], ["pending", 0], ["pending", 0]]);
    // Off already, or gone: there is nobody to tell a second time.
    expect(turnOffOutboundWebhook(db, hook.id, "again", iso(6))).toBeUndefined();
    expect(turnOffOutboundWebhook(db, "owh_nobody", "again", iso(6))).toBeUndefined();
  });

  // @spec INV-DISPATCH-125
  it("are given up at once when another try could not help, and the next one goes out", () => {
    const { db, hook, ids, listed, view } = withPings(2);
    const [first = "", second = ""] = ids;
    expect(recordDeliveryAttempt(db, first, { ok: false, status: 410, error: "The receiver answered 410", retry: false }, at(5))).toMatchObject({ over: true });
    expect(listed(hook.id).find(({ id }) => id === first)).toMatchObject({ status: "failed", attempts: 1, responseStatus: 410, nextAttemptAt: null, finishedAt: iso(5) });
    // The receiver answers, so the webhook stays on.
    expect(view(hook.id)).toMatchObject({ enabled: true, failureCount: 1 });
    expect(nextDueDelivery(db, cipher, hook.id, iso(5))?.id).toBe(second);
  });

  it("keep no more of an error than fits, and leave a delivery alone that is over or gone", () => {
    const { db, hook, ids, listed } = withPings(1);
    const [id = ""] = ids;
    recordDeliveryAttempt(db, id, { ok: false, error: "x".repeat(5000), retry: true }, at(1));
    expect(listed(hook.id)[0]?.lastError).toHaveLength(300);
    recordDeliveryAttempt(db, id, { ok: true, status: 200 }, at(2));
    // A second answer for the same try, and one for a delivery that was deleted with its webhook.
    expect(recordDeliveryAttempt(db, id, RETRY, at(3))).toMatchObject({ over: true });
    expect(recordDeliveryAttempt(db, "owd_gone", RETRY, at(3))).toMatchObject({ over: true });
    expect(listed(hook.id)[0]).toMatchObject({ status: "delivered", attempts: 2 });
  });

  it("cannot be signed when the secret cannot be read any more, which the delivery says", () => {
    const { db, hook } = withPings(1);
    db.update(outboundWebhooks).set({ encrypted_secret: "from another key" }).run();
    expect(nextDueDelivery(db, cipher, hook.id, iso(1))).toMatchObject({ secret: null });
  });

  it("are not asked for of a webhook that is off", () => {
    const { db, create } = setup();
    const off = create({ enabled: false });
    expect(codeOf(pingOutboundWebhook(db, off.id, iso()))).toContain("conflict: ");
  });

  it("are kept for thirty days, and then removed, whether they got through or still wait", () => {
    const { db, hook, ids, listed } = withPings(3);
    const [first = "", second = ""] = ids;
    recordDeliveryAttempt(db, first, { ok: true, status: 200 }, at(1));
    db.update(outboundWebhookDeliveries).set({ created_at: iso(-DELIVERY_LOG_DAYS * 86_400 - 1) }).run();
    const fresh = pingOutboundWebhook(db, hook.id, iso(5));
    expect(pruneOutboundDeliveries(db, at(6))).toBe(3);
    expect(listed(hook.id).map(({ id }) => id)).toEqual(fresh instanceof ControlPlaneError ? [] : [fresh.id]);
    expect(second).not.toBe("");
    expect(pruneOutboundDeliveries(db, at(7))).toBe(0);
  });
});
