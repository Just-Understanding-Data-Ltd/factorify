import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Collapsible, CollapsibleEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../../components/ui/sonner";
import type { WebhookTriggerView } from "../../../lib/types";
import { anyAnswer, button, choice } from "../../../testing";
import { armRow, banditsData, busy, factories } from "../../../testing/fixtures";
import { CreateWebhookCommand, UpdateWebhookCommand } from "../queries";
import { WebhookForm, WebhookFormEvents } from "./webhook-form";

const { text } = Locator;
const { role } = HtmlLocator;
const at = "2026-12-21T07:00:00.000Z";
const saved: WebhookTriggerView = {
  id: "wh-1", name: "Site", factoryId: "articles", queueId: "default", armId: "arm-2", secretHint: "whse••••85bb", signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id",
  filterRules: [{ path: "event", op: "eq", value: "post.published" }], payloadMap: [], enabled: true, totalDeliveries: 4, matchedDeliveries: 2, lastDeliveryAt: at, ingestPath: "/v1/webhooks/wh-1/ingest", createdAt: at, updatedAt: at,
};
const arms = [armRow(), armRow({ id: "arm-2", slug: "warm" }), armRow({ id: "arm-4", slug: "sharp", factory_id: "clips" })];

const start = (webhook: WebhookTriggerView | null) => HtmlScene.start(WebhookForm, { saved: webhook });
const open = (webhook: WebhookTriggerView | null = null, webhooks: ReadonlyArray<WebhookTriggerView> = [saved]) =>
  start(webhook).loaded("webhooks", webhooks).loaded("factories", factories).loaded("bandits", banditsData(arms)).loaded("queues", ["default", "slow"]);
const box = (name: string | RegExp) => role("textbox", { name });
const select = (name: string | RegExp) => role("combobox", { name });
const create = button("Create webhook");
const save = button("Save");
const add = button("Add a condition");
/** The focus went to where somebody goes on. */
const focused = [HtmlCommand.Focus, { found: true }] as const;
const unfolded = [Collapsible, "More options", CollapsibleEvents.Toggled({ open: true, reason: "trigger-press" })] as const;
const asked = { name: "Articles", factoryId: "articles", queueId: "default", armId: "auto", filterRules: [] } as const;

describe("the form of a webhook", () => {
  it("needs nothing filled in but what somebody wants otherwise", () => {
    open().expect(box("Name")).toHaveValue("Articles").expect(text("Every call starts a run.")).toExist().click(create).expectHas(CreateWebhookCommand.make(asked).pipe(anyAnswer));
    open()
      .change(select("Factory"), "clips")
      .expect(box("Name")).toHaveValue("Clips")
      .type(box("Name"), "Contact form")
      .submit(box("Name"))
      .expectHas(CreateWebhookCommand.make({ ...asked, factoryId: "clips", name: "Contact form" }).pipe(anyAnswer));
    // Two with one name are hard to tell apart.
    open(null, [{ ...saved, name: "Articles" }]).expect(box("Name")).toHaveValue("Articles 2").type(box("Name"), "articles").expect(text("Another webhook has this name too")).toExist();
  });

  it("hands on the secret of a new one, which is shown only once", () => {
    open().click(create).resolve(CreateWebhookCommand, { trigger: saved, signingSecretOnce: "whsec_once" }).emitted(WebhookFormEvents.Created({ webhook: saved, secret: "whsec_once" }));
  });

  it("asks what a call has to say", () => {
    const part = box("Part of the call");
    open().click(add).resolve(...focused).expect(text("Every call starts a run.")).toBeAbsent().expect(create).toBeDisabled().expect(text("Fill in the condition, or remove it")).toExist()
      .type(part, "event").expect(text('Say what "event" has to be')).toExist().expect(create).toBeDisabled()
      .type(box("Value"), "post.published").click(create)
      .expectHas(CreateWebhookCommand.make({ ...asked, filterRules: [{ path: "event", op: "eq", value: "post.published" }] }).pipe(anyAnswer));
    const event = () => open().click(add).resolve(...focused).type(part, "event");
    event().change(select("Has to"), "in").type(box("Value"), "a, b").click(create).expectHas(CreateWebhookCommand.make({ ...asked, filterRules: [{ path: "event", op: "in", value: ["a", "b"] }] }).pipe(anyAnswer));
    event().change(select("Has to"), "exists").expect(box("Value")).toBeAbsent().click(create).expectHas(CreateWebhookCommand.make({ ...asked, filterRules: [{ path: "event", op: "exists" }] }).pipe(anyAnswer));
    event().click(button("Remove the condition")).resolve(...focused).expect(text("Every call starts a run.")).toExist().click(create).expectHas(CreateWebhookCommand.make(asked).pipe(anyAnswer));
  });

  it("changes and removes the condition that somebody means", () => {
    const rules = [{ path: "event", op: "eq", value: "a" }, { path: "lang", op: "eq", value: "en" }] as const;
    const second = (locator: Locator.Locator) => Locator.make("the second", (root) => Locator.all(root, locator).slice(1, 2));
    open({ ...saved, filterRules: rules }).type(second(box("Value")), "de").click(save)
      .expectHas(UpdateWebhookCommand.make({ triggerId: "wh-1", filterRules: [{ path: "event", op: "eq", value: "a" }, { path: "lang", op: "eq", value: "de" }] }).pipe(anyAnswer));
    open({ ...saved, filterRules: rules }).click(second(button("Remove the condition"))).resolve(...focused).click(save)
      .expectHas(UpdateWebhookCommand.make({ triggerId: "wh-1", filterRules: [{ path: "event", op: "eq", value: "a" }] }).pipe(anyAnswer));
  });

  it("opens with what is saved, and sends only what was changed", () => {
    open(saved).expect(box("Name")).toHaveValue("Site").expect(box("Part of the call")).toHaveValue("event").expect(box("Value")).toHaveValue("post.published")
      .click(save).emitted(WebhookFormEvents.Closed()).expectNone();
    open(saved).type(box("Name"), "Blog").click(save).expectHas(UpdateWebhookCommand.make({ triggerId: "wh-1", name: "Blog" }).pipe(anyAnswer))
      .resolve(UpdateWebhookCommand, { trigger: { ...saved, name: "Blog" } })
      .sent(ToastProvider, toast.success({ id: "webhook-saved", title: 'Saved "Blog"' }))
      .emitted(WebhookFormEvents.Closed());
    // Another factory has other variants.
    open(saved).change(select("Factory"), "clips").click(save).expectHas(UpdateWebhookCommand.make({ triggerId: "wh-1", factoryId: "clips", armId: "auto" }).pipe(anyAnswer));
  });

  it("has the queue, the variant and the names of the headers folded away", () => {
    open().expect(text("Queue, variant, and the headers of a sender that has its own")).toExist().childEmit(...unfolded)
      .change(choice("slow"), "slow").change(choice("arm-2"), "arm-2").type(box("Header of the signature"), "X-Hub-Signature-256").type(box("Header of the call's number"), "X-GitHub-Delivery")
      .click(create)
      .expectHas(CreateWebhookCommand.make({ ...asked, queueId: "slow", armId: "arm-2", signatureHeader: "x-hub-signature-256", idempotencyHeader: "x-github-delivery" }).pipe(anyAnswer));
    open().childEmit(...unfolded).type(box("Header of the signature"), "my signature").expect(create).toBeDisabled().expect(text('"my signature" cannot be the name of a header')).toExist();
    // The sender of a saved one knows them already.
    open(saved).childEmit(...unfolded).expect(box("Header of the signature")).toBeAbsent();
  });

  // One that was opened before the factories had loaded once named the example factory.
  it("is for the first factory while none is picked, also when it was opened before they loaded", () => {
    const form = start(null).loaded("webhooks", []).keepPending("factories").loaded("bandits", banditsData([])).loaded("queues", ["default"]).expect(create).toBeDisabled().expect(text("The factories are still loading")).toExist();
    form.loaded("factories", factories).expect(select("Factory")).toHaveValue("articles").click(create).expectHas(CreateWebhookCommand.make(asked).pipe(anyAnswer));
  });

  it("stays open with what was typed when the control plane refuses, and says why until something is changed", () => {
    const refused = open().type(box("Name"), "Alerts").click(create).expect(create).toBeDisabled().fail(CreateWebhookCommand, busy);
    refused.expect(role("alert")).toHaveText("It was not saved. Busy").expect(box("Name")).toHaveValue("Alerts").expect(create).toBeDisabled(false);
    refused.click(button("Add a condition")).resolve(...focused).expect(role("alert")).toBeAbsent();
  });

  it("says when it was changed or deleted somewhere else, and can make it again", () => {
    open(saved, [{ ...saved, name: "Blog" }]).expect(text("This webhook was changed while the form was open")).toExist();
    // Its counts go on while the form is open, which is no change.
    open(saved, [{ ...saved, totalDeliveries: 5, enabled: false }]).expect(text("while the form was open")).toBeAbsent();
    open({ ...saved, signatureHeader: "x-hub-signature-256" }, []).expect(text("This webhook was deleted while the form was open")).toExist().click(button("Create it again"))
      .expectHas(CreateWebhookCommand.make({ name: "Site", factoryId: "articles", queueId: "default", armId: "arm-2", filterRules: saved.filterRules, signatureHeader: "x-hub-signature-256" }).pipe(anyAnswer));
  });
});
