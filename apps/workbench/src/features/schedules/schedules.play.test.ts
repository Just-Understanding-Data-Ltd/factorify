/** Schedules and webhooks as a person makes, uses and deletes them, over a control plane that keeps what the page sends. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Schema } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebhookCall, WebhookTriggerView, WorkflowScheduleRow } from "../../lib/types";
import { button, inWorkbench } from "../../testing";
import { factories, factoryRow } from "../../testing/fixtures";

const { text } = Locator;
const { label, role } = HtmlLocator;

/** Monday, 6 in the morning, and when a schedule for 7 runs next. */
const now = "2026-12-21T06:00:00.000Z";
const next = "2026-12-21T07:00:00.000Z";
const SECRET = "whsec_shown_once";

const newSchedule = Schema.decodeSync(Schema.fromJsonString(cp.schedules.createSchedule.input));
const newWebhook = Schema.decodeSync(Schema.fromJsonString(cp.webhooks.createWebhook.input));
const changes = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ name: Schema.optionalKey(Schema.String), status: Schema.optionalKey(Schema.Literals(["active", "paused"])) })));

const scheduleRow = (body: string): WorkflowScheduleRow => {
  const { name, factoryId, cronExpr, timezone = "UTC", payloadJson = "{}" } = newSchedule(body);
  return {
    id: "sch-1", name, factory_id: factoryId, queue_id: "default", arm_id: "auto", cron_expr: cronExpr, timezone, status: "active", overlap_policy: "skip", batch_size: 1, priority: "normal",
    payload_json: payloadJson, next_run_at: next, last_run_at: null, last_run_id: null, total_runs: 0, skipped_runs: 0, buffered_pending: 0, last_error: null, created_at: now, updated_at: now,
    upcomingRuns: [next], lastRuns: [], openRuns: { count: 0, oldest: null }, obstacle: null,
  };
};
const webhookView = (body: string): WebhookTriggerView => {
  const { name, factoryId, filterRules = [], payloadMap = [] } = newWebhook(body);
  return {
    id: "wh-1", name, factoryId, queueId: "default", armId: "auto", secretHint: "whse••••once", signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id", filterRules, payloadMap, enabled: true,
    totalDeliveries: 0, matchedDeliveries: 0, lastDeliveryAt: null, ingestPath: "/v1/webhooks/wh-1/ingest", createdAt: now, updatedAt: now, obstacle: null,
  };
};

/** A control plane that keeps one schedule and one webhook. Gives what the page asked it to change, in order. */
const stubStarters = (rows = factories) => {
  const asked: Array<string> = [];
  let schedule: WorkflowScheduleRow | undefined;
  let webhook: WebhookTriggerView | undefined;
  let calls: ReadonlyArray<WebhookCall> = [];
  /** Null for what is not there, or no longer. */
  const answer = (request: string, body: string): object | null => {
    switch (request) {
      case "GET /v1/factories":
        return { factories: rows, rubrics: [] };
      case "GET /v1/schedules":
        return { schedules: schedule === undefined ? [] : [schedule], presets: [] };
      case "POST /v1/schedules":
        schedule = scheduleRow(body);
        return { ok: true, schedule };
      case "PATCH /v1/schedules/sch-1":
        schedule = schedule && { ...schedule, ...changes(body) };
        return { ok: true, schedule };
      case "POST /v1/schedules/sch-1/trigger":
        schedule = schedule && { ...schedule, total_runs: 1, last_run_at: now, last_run_id: "run_1", lastRuns: [{ id: "run_1", status: "queued", created_at: now, updated_at: now }] };
        return { ok: true, scheduleId: "sch-1", scheduleName: schedule?.name, factoryId: schedule?.factory_id, queueId: "default", nextRunAt: next, outcome: "triggered", createdRunIds: ["run_1"] };
      case "DELETE /v1/schedules/sch-1": {
        const deleted = schedule !== undefined;
        schedule = undefined;
        return deleted ? { ok: true, deleted, scheduleId: "sch-1" } : null;
      }
      case "GET /v1/webhooks":
        return { triggers: webhook === undefined ? [] : [webhook] };
      case "POST /v1/webhooks":
        webhook = webhookView(body);
        return { trigger: webhook, signingSecretOnce: SECRET };
      case "POST /v1/webhooks/wh-1/test":
        calls = [{ id: "call-1", trigger_id: "wh-1", delivery_key: "test_1", status: "enqueued", enqueued_run_id: "run_2", detail: "Enqueued run run_2", created_at: now, signed_sha256: null }];
        webhook = webhook && { ...webhook, totalDeliveries: 1, matchedDeliveries: 1, lastDeliveryAt: now };
        return { ok: true, status: "enqueued", runId: "run_2", detail: "Enqueued run run_2" };
      case "GET /v1/webhooks/wh-1/deliveries":
        return { deliveries: calls };
      case "DELETE /v1/webhooks/wh-1": {
        const deleted = webhook !== undefined;
        webhook = undefined;
        return deleted ? { ok: true } : null;
      }
      default:
        return { ok: true };
    }
  };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const request = `${init?.method ?? "GET"} ${new URL(url, "http://workbench").pathname}`;
    const body = typeof init?.body === "string" ? init.body : "";
    if (!request.startsWith("GET")) asked.push(request);
    const found = answer(request, body);
    return Promise.resolve(found === null ? Response.json({ error: "Not found" }, { status: 404 }) : Response.json(found));
  });
  return asked;
};

const inList = (words: string) => Locator.inside(Locator.tag("li"), text(words));
const inMenu = (name: string) => role("menuitem", { name });
const question = (name: string) => role("alertdialog", { name });

beforeEach(() => {
  vi.stubEnv("TZ", "Europe/London");
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
});

it("a schedule is made in the form, run, turned off, changed and deleted, and the list says so each time", () => {
  const asked = stubStarters();
  return inWorkbench("/schedules", (play) =>
    Effect.gen(function* () {
      yield* play.click(button(/^Every weekday morning/));
      yield* play.type(label("Name"), "Tide report");
      yield* play.click(button(/^More options/));
      yield* play.type(label("Topic"), "Spring tides");
      yield* play.click(button("Create schedule"));
      for (const said of ["Tide report", "Every weekday at 07:00, London time", "Next run in 1 hour", "Not run yet"]) yield* play.expect(inList(said)).toExist();

      yield* play.click(button("Actions for Tide report"));
      yield* play.click(inMenu("Run now"));
      yield* play.expect(text('"Tide report" started 1 run')).toExist();
      yield* play.expect(inList("Last run is queued")).toExist();

      yield* play.click(role("switch", { name: "Tide report" }));
      yield* play.expect(role("switch", { name: "Tide report" })).toBeChecked(false);
      yield* play.expect(inList("Off")).toExist();

      yield* play.click(button("Actions for Tide report"));
      yield* play.click(inMenu("Edit"));
      yield* play.expect(label("Name")).toHaveValue("Tide report");
      yield* play.click(button(/^More options/));
      yield* play.expect(label("Topic")).toHaveValue("Spring tides");
      yield* play.type(label("Name"), "Tides");
      yield* play.submit(label("Name"));

      yield* play.click(button("Actions for Tides"));
      yield* play.click(inMenu("Delete"));
      yield* play.expect(question('Delete "Tides"?')).toHaveText(/The run that it has started stays/);
      yield* play.click(button("Delete"));
      yield* play.expect(text("No schedules yet")).toExist();
      expect(asked).toEqual([
        "POST /v1/schedules",
        "POST /v1/schedules/sch-1/trigger",
        "PATCH /v1/schedules/sch-1",
        "PATCH /v1/schedules/sch-1",
        "DELETE /v1/schedules/sch-1",
      ]);
    }),
  );
});

it("a webhook is made for what another app calls, shows its secret this once, is tried, says what came of the call, and is deleted", () => {
  const asked = stubStarters([factoryRow("articles", { name: "Articles", inputFields: [{ key: "topic", label: "Topic", type: "string", isRequired: true, example: "An example" }] })]);
  return inWorkbench("/schedules", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("New webhook"));
      yield* play.type(label("Name"), "Site");
      yield* play.type(label("Topic"), "data.title");
      yield* play.click(button("Add a condition"));
      yield* play.expect(label("Part of the call")).toBeFocused();
      yield* play.type(label("Part of the call"), "event");
      yield* play.type(label("Value"), "post.published");
      yield* play.click(button("Create webhook"));

      yield* play.expect(role("dialog", { name: '"Site" can be called now' })).toExist();
      yield* play.expect(text(SECRET)).toHaveCount(1);
      yield* play.expect(text("SECRET='paste the secret here'")).toExist();
      yield* play.expect(text("A JSON object with data.title. Without that it is refused. A run starts only when event is post.published.")).toExist();
      yield* play.expect(text(`BODY='{"data":{"title":"An example"},"event":"post.published"}'`)).toExist();
      yield* play.click(button("Done"));
      yield* play.expect(text(SECRET)).toBeAbsent();
      for (const said of ["Site", "Only when event is post.published", "No call got through yet"]) yield* play.expect(inList(said)).toExist();

      yield* play.click(button("Actions for Site"));
      yield* play.click(inMenu("Send a test"));
      yield* play.expect(text("This should get through")).toExist();
      yield* play.type(label("What to send"), '{"event":"post.published","title":"Tides"}');
      yield* play.expect(text("It would be refused: data.title is missing")).toExist();
      yield* play.type(label("What to send"), '{"event":"post.published","data":{"title":"Tides"}}');
      yield* play.click(button("Send"));
      yield* play.expect(role("link", { name: "Open the run" })).toHaveAttribute("href", "/workflows/run_2");
      yield* play.click(button("Done"));
      yield* play.expect(inList("Last called just now")).toExist();
      yield* play.click(button("Last calls"));
      yield* play.expect(role("link", { name: "Started a run" })).toHaveAttribute("href", "/workflows/run_2");
      yield* play.expect(inList(", from a test")).toExist();

      yield* play.click(button("Actions for Site"));
      yield* play.click(inMenu("How to call it"));
      yield* play.expect(text("It was shown when the webhook was made, and looks like whse••••once.")).toExist();
      yield* play.click(button("Done"));

      yield* play.click(button("Actions for Site"));
      yield* play.click(inMenu("Delete"));
      yield* play.expect(question('Delete "Site"?')).toExist();
      yield* play.click(button("Delete"));
      yield* play.expect(text("No webhooks yet")).toExist();
      expect(asked).toEqual(["POST /v1/webhooks", "POST /v1/webhooks/wh-1/test", "DELETE /v1/webhooks/wh-1"]);
    }),
  );
});

it("what somebody else has deleted meanwhile is deleted like any other", () => {
  stubStarters();
  const deletedElsewhere = (path: string) => Effect.promise(() => fetch(path, { method: "DELETE" }));
  return inWorkbench("/schedules", (play) =>
    Effect.gen(function* () {
      yield* play.click(button(/^Every weekday morning/));
      yield* play.type(label("Name"), "Tides");
      yield* play.click(button("Create schedule"));
      yield* play.click(button("Actions for Tides"));
      yield* play.click(inMenu("Delete"));
      yield* deletedElsewhere("/v1/schedules/sch-1");
      yield* play.click(button("Delete"));
      yield* play.expect(question('Delete "Tides"?')).toBeAbsent();
      yield* play.expect(text("No schedules yet")).toExist();

      yield* play.click(button("New webhook"));
      yield* play.type(label("Name"), "Site");
      yield* play.click(button("Create webhook"));
      yield* play.click(button("Done"));
      yield* play.click(button("Actions for Site"));
      yield* play.click(inMenu("Delete"));
      yield* deletedElsewhere("/v1/webhooks/wh-1");
      yield* play.click(button("Delete"));
      yield* play.expect(question('Delete "Site"?')).toBeAbsent();
      yield* play.expect(text("No webhooks yet")).toExist();
    }),
  );
});

it("the focus stays on the button when the control plane refuses, so that the same key tries again", () => {
  stubStarters();
  const { fetch: working } = globalThis;
  const refusing = () => vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (init?.method ?? "GET") === "GET" ? working(url, init) : Promise.resolve(Response.json({ error: "The database is busy" }, { status: 500 })));
  const answering = () => vi.stubGlobal("fetch", working);
  return inWorkbench("/schedules", (play) =>
    Effect.gen(function* () {
      yield* play.click(button(/^Every weekday morning/));
      yield* play.type(label("Name"), "Tides");
      refusing();
      yield* play.click(button("Create schedule"));
      yield* play.expect(role("alert")).toHaveText("It was not saved. The database is busy");
      yield* play.expect(button("Create schedule")).toBeFocused();
      answering();
      yield* play.click(button("Create schedule"));

      yield* play.click(button("Actions for Tides"));
      yield* play.click(inMenu("Delete"));
      refusing();
      yield* play.click(button("Delete"));
      yield* play.expect(role("alert")).toHaveText("It was not deleted. The database is busy");
      yield* play.expect(button("Delete")).toBeFocused();
    }),
  );
});
