/** An outbound webhook as a person makes, tries, changes and deletes it, over a control plane that keeps what the page sends. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Schema, Struct } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OutboundDelivery, OutboundWebhookView } from "../../lib/types";
import { button, inWorkbench } from "../../testing";
import { delivery, outboundWebhook, workspaceRow } from "../../testing/fixtures";

const { text } = Locator;
const { label, role } = HtmlLocator;

const now = "2026-12-21T15:30:00.000Z";
const FIRST = "whsec_the_first_secret";
const SECOND = "whsec_the_second_secret";

const created = Schema.decodeSync(Schema.fromJsonString(cp.outboundWebhooks.createOutboundWebhook.input));
const changed = Schema.decodeSync(Schema.fromJsonString(cp.outboundWebhooks.updateOutboundWebhook.input.mapFields(Struct.omit(["webhookId", "workbenchUrl"]))));

/** What a browser keeps for a page, which records all that is put into it. */
const storage = () => {
  const kept = new Map<string, string>();
  return { kept, getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key), clear: () => kept.clear() };
};

/** A control plane that keeps one outbound webhook. Gives every request that the page made, with what it sent. */
const stubOutbound = () => {
  const asked: Array<string> = [];
  let webhook: OutboundWebhookView | undefined;
  let deliveries: ReadonlyArray<OutboundDelivery> = [];
  /** Null for what is not there. */
  const answer = (request: string, body: string): object | null => {
    switch (request) {
      case "GET /v1/outbound-webhooks":
        return { webhooks: webhook === undefined ? [] : [webhook] };
      case "POST /v1/outbound-webhooks": {
        const { name, url, events, workspaceId = "*", enabled = true } = created(body);
        webhook = outboundWebhook({ name, url, events, workspaceId, enabled, secretHint: "whsec_th••••et" });
        return { webhook, signingSecretOnce: FIRST };
      }
      case "PUT /v1/outbound-webhooks/owh-1": {
        const { name, url, events, workspaceId, enabled } = changed(body);
        // What is left out stays.
        webhook = webhook && { ...webhook, name: name ?? webhook.name, url: url ?? webhook.url, events: events ?? webhook.events, workspaceId: workspaceId ?? webhook.workspaceId, enabled: enabled ?? webhook.enabled };
        return webhook === undefined ? null : { webhook };
      }
      case "POST /v1/outbound-webhooks/owh-1/rotate-secret":
        return webhook === undefined ? null : { webhook, signingSecretOnce: SECOND };
      case "POST /v1/outbound-webhooks/owh-1/ping": {
        const ping = delivery({ id: "dlv-ping", eventType: "webhook.ping", runId: null, status: "delivered", attempts: 1, responseStatus: 204, createdAt: now, finishedAt: now });
        deliveries = [ping];
        webhook = webhook && { ...webhook, lastStatus: "delivered", lastAttemptAt: now, lastSuccessAt: now };
        return { delivery: ping };
      }
      case "GET /v1/outbound-webhooks/owh-1/deliveries":
        return { deliveries };
      case "DELETE /v1/outbound-webhooks/owh-1": {
        const deleted = webhook !== undefined;
        webhook = undefined;
        return deleted ? { ok: true } : null;
      }
      case "GET /v1/workspaces":
        return { workspaces: [workspaceRow("acme")], totalCount: 1, runsWithoutWorkspace: 0 };
      case "GET /v1/workspace-budgets":
        return { budgets: [], totalCount: 0 };
      default:
        return { ok: true };
    }
  };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { pathname, search } = new URL(url, "http://workbench");
    const request = `${init?.method ?? "GET"} ${pathname}`;
    const body = typeof init?.body === "string" ? init.body : "";
    asked.push(`${request}${search} ${body} ${JSON.stringify(init?.headers ?? {})}`);
    const found = answer(request, body);
    return Promise.resolve(found === null ? Response.json({ error: "Not found" }, { status: 404 }) : Response.json(found));
  });
  return asked;
};

const inRow = (words: string) => Locator.inside(Locator.tag("li"), text(words));
const inMenu = (name: string) => role("menuitem", { name });
const changes = (asked: ReadonlyArray<string>) => asked.filter((request) => !request.startsWith("GET")).map((request) => request.split(" ").slice(0, 2).join(" "));

beforeEach(() => {
  vi.stubEnv("TZ", "Europe/London");
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
});

it("an outbound webhook is made, shows its secret this once, gets a new one, is sent a ping, turned off, changed and deleted", () => {
  const asked = stubOutbound();
  const [local, session] = [storage(), storage()];
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", session);
  return inWorkbench("/settings/outbound-webhooks", (play) =>
    Effect.gen(function* () {
      const router = yield* Router.Router;
      yield* play.expect(text("No outbound webhooks yet")).toExist();
      yield* play.click(button("New webhook"));
      yield* play.type(label("Name"), "Billing");
      yield* play.type(label("Address"), "https://billing.example/hooks/factorify");
      yield* play.click(button("Make webhook"));

      // The secret is shown once, in full, with what the receiver has to know.
      yield* play.expect(role("dialog", { name: '"Billing" is told from now on' })).toExist();
      yield* play.expect(text(FIRST, { exact: true })).toHaveCount(1);
      yield* play.expect(text("This is the only time that it is shown.")).toExist();
      yield* play.expect(text("X-Factorify-Signature")).toExist();
      yield* play.click(button("I have kept it"));
      yield* play.expect(text(FIRST)).toBeAbsent();
      for (const said of ["Billing", "https://billing.example/hooks/factorify", "Active", "Every run", "Nothing sent yet"]) yield* play.expect(inRow(said)).toExist();

      // Rotating asks first, and shows the new one once. Whoever leaves the page while it is shown does not find it on the way back.
      yield* play.click(button("Actions for Billing"));
      yield* play.click(inMenu("Rotate the secret"));
      yield* play.expect(role("alertdialog", { name: 'Rotate the secret of "Billing"?' })).toExist();
      yield* play.click(button("Rotate secret"));
      yield* play.expect(role("dialog", { name: 'The new secret of "Billing"' })).toExist();
      yield* play.expect(text(SECOND, { exact: true })).toHaveCount(1);
      yield* play.expect(text(FIRST)).toBeAbsent();
      yield* router.navigate("/workspaces");
      yield* play.expect(role("heading", { name: "Workspaces" })).toExist();
      yield* play.expect(text(SECOND)).toBeAbsent();
      yield* router.back;
      yield* play.expect(inRow("Billing")).toExist();
      yield* play.expect(text(SECOND)).toBeAbsent();
      yield* play.expect(role("dialog", { name: 'The new secret of "Billing"' })).toBeAbsent();
      yield* play.expect(role("alertdialog")).toBeAbsent();

      yield* play.click(button("Actions for Billing"));
      yield* play.click(inMenu("Send a ping"));
      yield* play.expect(text('A ping is on its way to "Billing"')).toExist();
      for (const said of ["Delivered", "webhook.ping", "HTTP 204", "At the first try"]) yield* play.expect(inRow(said)).toExist();
      yield* play.expect(inRow("Delivered just now")).toExist();

      yield* play.click(role("switch", { name: "Billing" }));
      yield* play.expect(role("switch", { name: "Billing" })).toBeChecked(false);
      yield* play.expect(inRow("Paused")).toExist();

      yield* play.click(button("Actions for Billing"));
      yield* play.click(inMenu("Edit"));
      yield* play.expect(label("Name")).toHaveValue("Billing");
      yield* play.type(label("Workspace"), "acme");
      yield* play.click(role("checkbox", { name: "Waits for a review" }));
      yield* play.click(button("Save"));
      yield* play.expect(text('Saved "Billing"')).toExist();
      yield* play.expect(inRow("Told when a run passes and ends without passing")).toExist();
      yield* play.expect(Locator.inside(Locator.tag("li"), text("acme", { exact: true }))).toExist();

      yield* play.click(button("Actions for Billing"));
      yield* play.click(inMenu("Delete"));
      yield* play.expect(role("alertdialog", { name: 'Delete "Billing"?' })).toExist();
      yield* play.click(button("Delete"));
      yield* play.expect(text("No outbound webhooks yet")).toExist();

      expect(changes(asked)).toEqual([
        "POST /v1/outbound-webhooks",
        "POST /v1/outbound-webhooks/owh-1/rotate-secret",
        "POST /v1/outbound-webhooks/owh-1/ping",
        "PUT /v1/outbound-webhooks/owh-1",
        "PUT /v1/outbound-webhooks/owh-1",
        "DELETE /v1/outbound-webhooks/owh-1",
      ]);
      // Neither secret went anywhere but onto the page: into no address, no request and nothing that the browser keeps.
      const written = JSON.stringify([asked, [...local.kept], [...session.kept]]);
      expect(written).not.toContain(FIRST);
      expect(written).not.toContain(SECOND);
    }),
  );
});

it("is made for the workspace that the list is of, and listed with those for every run", () => {
  stubOutbound();
  return inWorkbench("/settings/outbound-webhooks?workspace=acme", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("New webhook"));
      yield* play.expect(label("Workspace")).toHaveValue("acme");
      yield* play.type(label("Name"), "Acme alerts");
      yield* play.type(label("Address"), "https://acme.example/in");
      yield* play.click(button("Make webhook"));
      yield* play.click(button("I have kept it"));
      yield* play.expect(inRow("Acme alerts")).toExist();
      yield* play.expect(role("combobox", { name: "Told of" })).toHaveValue("acme");
    }),
  );
});
