import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import type { StartField } from "../../../lib/start-values";
import type { WebhookTriggerView } from "../../../lib/types";
import { anyAnswer, button } from "../../../testing";
import { busy } from "../../../testing/fixtures";
import { TestWebhookCommand } from "../queries";
import { WebhookTest, WebhookTestEvents } from "./webhook-test";

const { text } = Locator;
const { role } = HtmlLocator;
const at = "2026-12-21T07:00:00.000Z";
const site: WebhookTriggerView = {
  id: "wh-1", name: "Site", factoryId: "articles", queueId: "default", armId: "auto", secretHint: "whse••••85bb", signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id",
  filterRules: [{ path: "event", op: "eq", value: "post.published" }], payloadMap: [], enabled: true, totalDeliveries: 4, matchedDeliveries: 2, lastDeliveryAt: at, ingestPath: "/v1/webhooks/wh-1/ingest", createdAt: at, updatedAt: at, obstacle: null,
};
const example = '{\n  "event": "post.published",\n  "title": "A test"\n}';
const body = role("textbox", { name: "What to send" });
const send = button("Send");
const open = (over: Partial<WebhookTriggerView> = {}, fields: ReadonlyArray<StartField> = []) => HtmlScene.start(WebhookTest, { webhook: { ...site, ...over }, fields });

describe("a test of a webhook", () => {
  it("starts from a call that the filter lets through, and leads to the run it started", () => {
    const sent = open().expect(body).toHaveValue(example).expect(text("This should get through")).toExist().click(send).expect(send).toHaveAttribute("aria-disabled", "true")
      .expectHas(TestWebhookCommand.make({ triggerId: "wh-1", rawBody: example }).pipe(anyAnswer));
    sent.resolve(TestWebhookCommand, { ok: true, status: "enqueued", runId: "run_1", detail: "Enqueued run run_1" })
      .expect(text("It started a run.")).toExist().expect(send).toBeDisabled(false)
      .expect(role("link", { name: "Open the run" })).toHaveAttribute("href", "/workflows/run_1");
  });

  it("says why nothing came of it, until something else is typed", () => {
    const draft = '{"event":"post.draft"}';
    const because = 'event is "post.draft", not "post.published"';
    const sent = open().type(body, draft).expect(text(`Its filter leaves this out: ${because}`)).toExist().click(send).expectHas(TestWebhookCommand.make({ triggerId: "wh-1", rawBody: draft }).pipe(anyAnswer))
      .resolve(TestWebhookCommand, { ok: true, status: "filtered", detail: `Left out by the filter: ${because}` });
    sent.expect(text("It started nothing.")).toExist().type(body, "{}").expect(text("It started nothing.")).toBeAbsent();
    open().click(send).resolve(TestWebhookCommand, { ok: true, status: "disabled", detail: "Webhook trigger is paused" }).expect(text("It started nothing. The webhook is off.")).toExist();
    open().click(send).fail(TestWebhookCommand, busy).expect(text("That did not work. Busy")).toExist().expect(send).toBeDisabled(false);
  });

  it("has what the runs of the factory need, and says what comes of a call without it", () => {
    const fields: ReadonlyArray<StartField> = [{ key: "topic", label: "Topic", type: "string", isRequired: true, example: "An example" }];
    const without = '{"event":"post.published"}';
    open({}, fields).expect(body).toHaveValue('{\n  "topic": "An example",\n  "event": "post.published"\n}').expect(text("This should get through")).toExist()
      // The control plane has the last word, so it can be sent all the same.
      .type(body, without).expect(text("It would be refused: topic is missing")).toExist().click(send).expectHas(TestWebhookCommand.make({ triggerId: "wh-1", rawBody: without }).pipe(anyAnswer));
  });

  it("does not send what no call can be", () => {
    open().type(body, "{").expect(send).toBeDisabled().expect(text('This is not a JSON object, such as {"title":"A test"}')).toExist();
  });

  it("is of no use while every call is refused, and says so", () => {
    open({ enabled: false }).expect(text("This webhook is off, so a test is refused as every call is. Turn it on first.")).toExist().expect(send).toBeDisabled();
    open({ obstacle: 'There is no factory "gone"' }).expect(text('A test is refused, as every call is. There is no factory "gone".')).toExist().expect(send).toBeDisabled();
  });

  it("can be left", () => {
    open().click(button("Cancel")).emitted(WebhookTestEvents.Closed());
    open().click(send).resolve(TestWebhookCommand, { ok: true, status: "enqueued", runId: "run_1", detail: "Enqueued run run_1" }).click(button("Done")).emitted(WebhookTestEvents.Closed());
  });
});
