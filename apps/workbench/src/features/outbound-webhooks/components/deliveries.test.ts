import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { beforeEach, describe, it, vi } from "vitest";
import { refresh } from "../../../lib/queries";
import type { OutboundDelivery } from "../../../lib/types";
import { button } from "../../../testing";
import { busy, delivery } from "../../../testing/fixtures";
import { Deliveries } from "./deliveries";

const { text } = Locator;
const { role } = HtmlLocator;
const now = Date.parse("2026-12-21T15:30:00.000Z");
const open = (deliveries: ReadonlyArray<OutboundDelivery>) => HtmlScene.start(Deliveries, { webhookId: "owh-1", now }).loaded("deliveries", deliveries);
const item = (words: string) => Locator.inside(Locator.tag("li"), text(words));

describe("the deliveries of an outbound webhook", () => {
  beforeEach(() => {
    vi.stubEnv("TZ", "Europe/London");
  });

  it("say what each told of, how the receiver answered, how often it was tried, and when", () => {
    const list = open([
      delivery(),
      delivery({ id: "dlv-2", eventType: "run.failed", runId: "run_2", status: "pending", attempts: 2, responseStatus: 503, lastError: "The receiver answered 503", nextAttemptAt: "2026-12-21T15:40:00.000Z", finishedAt: null }),
      delivery({ id: "dlv-3", eventType: "webhook.ping", runId: null, status: "failed", attempts: 1, responseStatus: null, lastError: "The receiver did not answer within 10 seconds" }),
    ]);
    for (const said of ["Delivered", "run.completed", "HTTP 200", "At the first try", "Today at 13:30"]) list.expect(item(said)).toExist();
    for (const said of ["Waits", "run.failed", "HTTP 503", "2 tries, next in 10 minutes", "The receiver answered 503"]) list.expect(item(said)).toExist();
    for (const said of ["Given up", "webhook.ping", "1 try", "The receiver did not answer within 10 seconds"]) list.expect(item(said)).toExist();
    // A run is led to, and a ping has none.
    list.expect(role("link", { name: "Its run" })).toHaveCount(2).expect(Locator.attr("href", "/workflows/run_2")).toExist();
  });

  it("show the newest few, and the rest when somebody asks", () => {
    const many = Array.from({ length: 11 }, (_, index) => delivery({ id: `dlv-${index}`, runId: `run_${index}` }));
    open(many).expect(role("link", { name: "Its run" })).toHaveCount(8).click(button("Show 3 more")).expect(role("link", { name: "Its run" })).toHaveCount(11).expect(button("Show 3 more")).toBeAbsent();
  });

  it("say that nothing was sent yet, and what a ping is good for", () => {
    open([]).expect(text("Nothing was sent to it yet. Send a ping to see that its receiver is reached and checks the signature.")).toExist();
  });

  it("wait in shape while they are read, and say why they could not be, with a way to try again", () => {
    HtmlScene.start(Deliveries, { webhookId: "owh-1", now }).expect(Locator.attr("aria-busy", "true")).toExist().expect(role("alert")).toBeAbsent();
    HtmlScene.start(Deliveries, { webhookId: "owh-1", now }).loadFailed("deliveries", busy).expect(role("alert")).toHaveText("The deliveries could not be loaded. BusyTry again")
      .click(button("Try again")).expectHas(refresh("outbound-webhooks"));
  });

  it("show what a receiver answered as it is written, whatever it holds", () => {
    open([delivery({ status: "failed", eventType: "<b>run.failed</b>", lastError: '<img src=x onerror="alert(1)"><script>alert(2)</script>' })])
      .expect(item('<img src=x onerror="alert(1)"><script>alert(2)</script>')).toExist().expect(item("<b>run.failed</b>")).toExist()
      .expect(Locator.tag("img")).toBeAbsent().expect(Locator.tag("script")).toBeAbsent().expect(Locator.tag("b")).toBeAbsent();
  });
});
