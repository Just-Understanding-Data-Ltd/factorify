import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Dialog, DialogEvents, Menu, MenuEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { beforeEach, describe, it, vi } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { refresh } from "../../lib/queries";
import type { WebhookTriggerView } from "../../lib/types";
import { anyAnswer, button } from "../../testing";
import { busy, factories, factoryRow } from "../../testing/fixtures";
import { WebhookForm, WebhookFormEvents } from "./components/webhook-form";
import { WebhookTest, WebhookTestEvents } from "./components/webhook-test";
import { DeleteWebhookCommand, UpdateWebhookCommand } from "./queries";
import { WebhooksSection } from "./webhooks-section";

const { text } = Locator;
const { role } = HtmlLocator;
const now = Date.parse("2026-12-21T15:30:00.000Z");
const at = "2026-12-21T07:00:00.000Z";
const site: WebhookTriggerView = {
  id: "wh-1", name: "Site", factoryId: "articles", queueId: "default", armId: "auto", secretHint: "whse••••85bb", signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id",
  filterRules: [{ path: "event", op: "eq", value: "post.published" }], payloadMap: [], enabled: true, totalDeliveries: 15, matchedDeliveries: 12, lastDeliveryAt: "2026-12-21T13:30:00.000Z",
  ingestPath: "/v1/webhooks/wh-1/ingest", createdAt: at, updatedAt: at, obstacle: null,
};
const form: WebhookTriggerView = { ...site, id: "wh-2", name: "Contact form", factoryId: "clips", filterRules: [], enabled: false, totalDeliveries: 0, matchedDeliveries: 0, lastDeliveryAt: null, ingestPath: "/v1/webhooks/wh-2/ingest" };

const open = (webhooks: ReadonlyArray<WebhookTriggerView>, origin = "https://factory.example") =>
  HtmlScene.start(WebhooksSection, { now, origin }).loaded("webhooks", webhooks).loaded("factories", factories);
/** What the menu of a webhook says when somebody picks from it, which a scene does not run. */
const picked = (id: string, action: string) => [Menu, `actions-${id}`, MenuEvents.Picked({ value: action })] as const;
const onOff = (name: string) => role("switch", { name });
/** Its runs cannot do without a topic. */
const strict = factoryRow("articles", { name: "Articles", inputFields: [{ key: "topic", label: "Topic", type: "string", isRequired: true, example: "An example" }] });

describe("the webhooks", () => {
  beforeEach(() => {
    vi.stubEnv("TZ", "Europe/London");
  });

  it("say which calls start a run, at what address, and what became of those that came", () => {
    const section = open([site, form]);
    for (const said of ["Site", "Only when event is post.published", "Articles", "Last called 2 hours ago", "Today at 13:30", "12 runs started", "3 calls left out by its filter"]) section.expect(Locator.inside(Locator.tag("li"), text(said))).toExist();
    for (const said of ["Contact form", "Every call starts a run", "Clips", "Off", "Every call is refused", "No runs started yet"]) section.expect(text(said)).toExist();
  });

  it("explain what they are good for while there is none", () => {
    open([]).expect(text("No webhooks yet")).toExist().click(button("New webhook")).childEmit(WebhookForm, "webhook form", WebhookFormEvents.Closed());
  });

  it("say when nothing can come of a call, and lead to what can be done about it", () => {
    open([{ ...site, factoryId: "gone", obstacle: 'There is no factory "gone"' }])
      .expect(text('Every call is refused. There is no factory "gone".')).toExist()
      .click(button("Choose another factory"))
      .childEmit(WebhookForm, "webhook form", WebhookFormEvents.Closed());
  });

  it("are turned on and off, one at a time", () => {
    const section = open([site, form]);
    section.expect(onOff("Site")).toBeChecked().expect(onOff("Contact form")).toBeChecked(false);
    section.click(onOff("Site")).expect(onOff("Site")).toBeDisabled().expect(onOff("Contact form")).toBeDisabled(false)
      .expectHas(UpdateWebhookCommand.make({ triggerId: "wh-1", enabled: false }).pipe(anyAnswer))
      .fail(UpdateWebhookCommand, busy)
      .sent(ToastProvider, toast.error({ id: "webhook-error", title: "That did not work", description: "Busy" }))
      .expect(onOff("Site")).toBeDisabled(false);
  });

  it("show their last calls when somebody asks, and only of one that was called", () => {
    const calls = button("Last calls");
    open([form]).expect(calls).toBeAbsent();
    open([site]).expect(calls).toHaveAttribute("aria-expanded", "false")
      .click(calls).expect(calls).toHaveAttribute("aria-expanded", "true")
      .click(calls).expect(calls).toHaveAttribute("aria-expanded", "false");
  });

  it("can be tried out from their menu", () => {
    open([site]).childEmit(...picked("wh-1", "test")).childEmit(WebhookTest, "webhook test", WebhookTestEvents.Closed());
  });

  it("show their secret once, when they are made, with all that the other app needs", () => {
    const made = open([]).click(button("New webhook")).childEmit(WebhookForm, "webhook form", WebhookFormEvents.Created({ webhook: site, secret: "whsec_once" }));
    made.expect(text('"Site" can be called now')).toExist().click(button("Done")).expect(text('"Site" can be called now')).toBeAbsent();
  });

  it("say how they are called later on, without the secret", () => {
    const how = open([site]).childEmit(...picked("wh-1", "how"));
    how.expect(text('How to call "Site"')).toExist().expect(text("whse••••85bb")).toExist();
    how.childEmit(Dialog, DialogEvents.RequestedClose({ reason: "escape-key" })).expect(text('How to call "Site"')).toBeAbsent();
  });

  it("say in words that nobody told where a call has what the factory needs, and lead to where to tell it", () => {
    const outdated: WebhookTriggerView = { ...site, payloadMap: [{ targetField: "tone", sourcePath: "data.tone" }], obstacle: 'Its payload map gives no "topic", which "articles" needs' };
    const section = () => HtmlScene.start(WebhooksSection, { now, origin: "" }).loaded("webhooks", [outdated]).loaded("factories", [strict]);
    section().expect(text('Every call is refused. Its runs need "Topic", and nobody has said where a call has it.')).toExist().click(button("Say where")).childEmit(WebhookForm, "webhook form", WebhookFormEvents.Closed());
    const both = factoryRow("articles", { inputFields: [...(strict.inputFields ?? []), { key: "sources", label: "Sources", type: "json", isRequired: true }] });
    HtmlScene.start(WebhooksSection, { now, origin: "" }).loaded("webhooks", [outdated]).loaded("factories", [both]).expect(text('Its runs need "Topic" and "Sources", and nobody has said where a call has them.')).toExist();
  });

  it("say what a call has to have for the factory that they start", () => {
    HtmlScene.start(WebhooksSection, { now, origin: "" }).loaded("webhooks", [site]).loaded("factories", [strict]).childEmit(...picked("wh-1", "how"))
      .expect(text("A JSON object with topic. Without that it is refused. A run starts only when event is post.published.")).toExist();
  });

  it("are deleted only once somebody has said so, knowing what stays", () => {
    const asked = open([site, form]).childEmit(...picked("wh-1", "delete"));
    asked.expect(text('Delete "Site"?')).toExist().expect(text("Calls to its address are refused from then on. The 12 runs that it has started stay.")).toExist().expectNone();
    asked.childEmit(Dialog, DialogEvents.RequestedClose({ reason: "escape-key" })).expect(text('Delete "Site"?')).toBeAbsent().expectNone();
    open([site, form]).childEmit(...picked("wh-2", "delete")).expect(text("Calls to its address are refused from then on. It has not started a run yet.")).toExist()
      .click(button("Delete"))
      .expectHas(DeleteWebhookCommand.make({ triggerId: "wh-2" }).pipe(anyAnswer))
      .resolve(DeleteWebhookCommand, { ok: true })
      .sent(ToastProvider, toast.success({ id: "webhook-done", title: 'Deleted "Contact form"' }))
      .expect(text('Delete "Contact form"?')).toBeAbsent();
  });

  it("say in the question why one was not deleted, until somebody tries again", () => {
    open([site]).childEmit(...picked("wh-1", "delete")).click(button("Delete")).expect(button("Delete")).toHaveAttribute("aria-disabled", "true")
      .fail(DeleteWebhookCommand, busy).expect(role("alert")).toHaveText("It was not deleted. Busy").expectNone()
      .click(button("Delete")).expect(role("alert")).toBeAbsent()
      .resolve(DeleteWebhookCommand, { ok: true }).expect(text('Delete "Site"?')).toBeAbsent();
    // Beside the list, when the question was closed by then.
    open([site]).childEmit(...picked("wh-1", "delete")).click(button("Delete")).keepPending(DeleteWebhookCommand).childEmit(Dialog, DialogEvents.RequestedClose({ reason: "escape-key" }))
      .fail(DeleteWebhookCommand, busy).sent(ToastProvider, toast.error({ id: "webhook-error", title: "That did not work", description: "Busy" }));
  });

  it("close nothing but the question once one is deleted: not a form that somebody has begun meanwhile", () => {
    open([site]).childEmit(...picked("wh-1", "delete")).click(button("Delete")).keepPending(DeleteWebhookCommand).childEmit(Dialog, DialogEvents.RequestedClose({ reason: "escape-key" }))
      .click(button("New webhook")).resolve(DeleteWebhookCommand, { ok: true }).sent(ToastProvider, toast.success({ id: "webhook-done", title: 'Deleted "Site"' }))
      .childEmit(WebhookForm, "webhook form", WebhookFormEvents.Closed());
  });

  it("are read again together with the factories that a new one needs", () => {
    HtmlScene.start(WebhooksSection, { now, origin: "" }).loadFailed("webhooks", busy).loadFailed("factories", busy)
      .expect(text("The webhooks could not be loaded")).toExist().click(button("Retry")).expectHas(refresh("all"));
  });
});
