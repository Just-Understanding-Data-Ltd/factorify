import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { refresh } from "../../lib/queries";
import type { WebhookTriggerView } from "../../lib/types";
import { anyAnswer, button, choice } from "../../testing";
import { busy, factories } from "../../testing/fixtures";
import { CreateWebhookCommand, DeleteWebhookCommand, TestWebhookCommand, ToggleWebhookCommand } from "./queries";
import { WebhooksSection } from "./webhooks-section";

const { text } = Locator;
const { placeholder, role } = HtmlLocator;
const at = "2026-12-21T07:00:00Z";

describe("the signed webhooks", () => {
  const webhook: WebhookTriggerView = {
    id: "wh-1", name: "CMS", factoryId: "articles", queueId: "default", armId: "auto", secretHint: "..ab", signatureHeader: "X-Signature", idempotencyHeader: "X-Id",
    filterRules: [], payloadMap: [], enabled: true, totalDeliveries: 4, matchedDeliveries: 2, lastDeliveryAt: null, ingestPath: "/v1/hooks/wh-1", createdAt: at, updatedAt: at,
  };
  const open = () => HtmlScene.start(WebhooksSection, {}).loaded("webhooks", [webhook]).loaded("factories", factories);

  it("are tested, paused and deleted", () => {
    open().expect(text("deliveries: 2/4")).toExist().click(button("Test")).expectHas(TestWebhookCommand.make({ triggerId: "wh-1" }).pipe(anyAnswer));
    open().click(button("Pause")).expectHas(ToggleWebhookCommand.make({ triggerId: "wh-1", enabled: false }).pipe(anyAnswer));
    open().click(button("Delete webhook")).expectHas(DeleteWebhookCommand.make({ triggerId: "wh-1" }).pipe(anyAnswer));
  });

  it("say how a test went, and warn when it queued nothing", () => {
    const tested = () => open().click(button("Test"));
    tested().resolve(TestWebhookCommand, { ok: true, status: "enqueued", detail: "Enqueued run r1" })
      .sent(ToastProvider, toast.success({ id: "wh-Enqueued run r1", title: "Enqueued run r1" }));
    tested().resolve(TestWebhookCommand, { ok: true, status: "disabled", detail: "Webhook trigger is paused" })
      .sent(ToastProvider, toast.warning({ id: "wh-Webhook trigger is paused", title: "Webhook trigger is paused" }));
  });

  it("are read again together with the factories that a new one needs", () => {
    HtmlScene.start(WebhooksSection, {}).loadFailed("webhooks", busy).loadFailed("factories", busy)
      .click(button("Retry")).expectHas(refresh("all"));
  });

  it("are made from the form, and show their secret once", () => {
    open()
      .click(button("New Webhook"))
      .expect(button("Create Webhook")).toBeDisabled()
      .type(placeholder("e.g. CMS Publish or Sentry Fatal"), "Alerts")
      .change(choice("clips"), "clips")
      .type(placeholder("default"), "")
      .type(placeholder("e.g. event or data.severity"), "event")
      .type(placeholder("e.g. post.published"), "post.published")
      .click(button("Create Webhook"))
      .expectHas(CreateWebhookCommand.make({ name: "Alerts", factoryId: "clips", queueId: "default", armId: "auto", filterPath: "event", filterValue: "post.published" }).pipe(anyAnswer))
      .resolve(CreateWebhookCommand, { trigger: webhook, signingSecretOnce: "the-secret" })
      .sent(ToastProvider, toast.success({ id: "wh-ok-CMS", title: 'Created signed webhook "CMS"' }))
      .expect(text("the-secret")).toExist()
      .click(button("Dismiss"))
      .expect(text("the-secret")).toBeAbsent()
      .expect(button("Create Webhook")).toBeAbsent();
  });

  // One that was opened before the factories had loaded once named the example factory.
  it("are for the first factory while none is picked, also when the form was opened before they loaded", () => {
    const form = HtmlScene.start(WebhooksSection, {})
      .loaded("webhooks", [])
      .keepPending("factories")
      .click(button("New Webhook"))
      .type(placeholder("e.g. CMS Publish or Sentry Fatal"), "Alerts")
      .expect(button("Create Webhook")).toBeDisabled()
      .loaded("factories", factories);
    form.expect(role("combobox", { name: "Target Factory" })).toHaveValue("articles").click(button("Create Webhook"))
      .expectHas(CreateWebhookCommand.make({ name: "Alerts", factoryId: "articles", queueId: "default", armId: "auto" }).pipe(anyAnswer));
  });

  it("keep their form open, with its words, when the control plane refuses", () => {
    const name = placeholder("e.g. CMS Publish or Sentry Fatal");
    open()
      .click(button("New Webhook"))
      .type(name, "Alerts")
      .click(button("Create Webhook"))
      .fail(CreateWebhookCommand, busy)
      .sent(ToastProvider, toast.error({ id: "wh-fail", title: "Webhook action failed", description: "Busy" }))
      .expect(name).toHaveValue("Alerts");
  });
});
