import { Head } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Menu, MenuEvents } from "effect/ui/kit";
import { Locator, Story } from "effect/ui/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { WorkbenchApiError } from "../../lib/errors";
import { refresh } from "../../lib/queries";
import { navigatePush, WorkbenchRoute } from "../../lib/routes";
import type { OutboundWebhookView } from "../../lib/types";
import { anyAnswer, button, escaped } from "../../testing";
import { busy, delivery, outboundWebhook, workspaceRow } from "../../testing/fixtures";
import { OutboundForm, OutboundFormEvents } from "./components/outbound-form";
import { RotateSecret, RotateSecretEvents } from "./components/rotate-secret";
import { OutboundWebhooksMessage, OutboundWebhooksPage } from "./outbound-webhooks-page";
import { DeleteOutboundWebhookCommand, PingOutboundWebhookCommand, UpdateOutboundWebhookCommand } from "./queries";

const { text } = Locator;
const { role } = HtmlLocator;
const now = Date.parse("2026-12-21T15:30:00.000Z");
const billing = outboundWebhook({ lastStatus: "delivered", lastAttemptAt: "2026-12-21T13:30:00.000Z", lastSuccessAt: "2026-12-21T13:30:00.000Z" });
const acme: OutboundWebhookView = { ...outboundWebhook({ id: "owh-2", name: "Acme alerts", url: "https://acme.example/factorify", workspaceId: "acme", events: ["run.waiting_for_review"], enabled: false }) };
const dead: OutboundWebhookView = {
  ...outboundWebhook({ id: "owh-3", name: "Old CRM", url: "https://crm.example/in", workspaceId: "north", enabled: false, failureCount: 20, pendingDeliveries: 4 }),
  lastStatus: "failed", lastAttemptAt: "2026-12-21T15:00:00.000Z", lastError: "Turned off: 20 tries in a row failed. The last: the receiver answered 503",
};

const open = (webhooks: ReadonlyArray<OutboundWebhookView>, workspace?: string) =>
  HtmlScene.start(OutboundWebhooksPage, workspace === undefined ? {} : { workspace })
    .loaded("webhooks", webhooks)
    .loaded("workspaces", [workspaceRow("acme")])
    .subscription("outbound-webhooks/clock", OutboundWebhooksMessage.Ticked({ now }));
/** What the menu of a webhook says when somebody picks from it, which a scene does not run. */
const picked = (id: string, action: string) => [Menu, `actions-${id}`, MenuEvents.Picked({ value: action })] as const;
const onOff = (name: string) => role("switch", { name });
const inRow = (words: string) => Locator.inside(Locator.tag("li"), text(words));
const done = (webhook: OutboundWebhookView) => ({ webhook });

describe("the outbound webhooks", () => {
  beforeEach(() => {
    vi.stubEnv("TZ", "Europe/London");
  });

  it("say where each sends, whose runs and what it is told of, how it stands and how its last try went", () => {
    const page = open([billing, acme, dead]);
    for (const said of ["Billing", "https://billing.example/hooks/factorify", "Active", "Every run", "Told when a run passes and ends without passing", "Delivered 2 hours ago", "Nothing waits"]) page.expect(inRow(said)).toExist();
    for (const said of ["Acme alerts", "Paused", "acme", "Told when a run waits for a review", "Nothing sent yet"]) page.expect(inRow(said)).toExist();
    for (const said of ["Old CRM", "Turned off", "north", "Failed 30 minutes ago", "4 deliveries wait", "Kept until it is turned on"]) page.expect(inRow(said)).toExist();
    page.expect(onOff("Billing")).toBeChecked().expect(onOff("Acme alerts")).toBeChecked(false);
    expect(Story.head(page.current)).toEqual([Head.title("Outbound webhooks · Factorify")]);
  });

  it("say why the control plane turned one off, and turn it on again from there", () => {
    open([dead]).expect(text("It was turned off, because nothing got through to it: 20 tries in a row failed. The last: the receiver answered 503. What waited is kept.")).toExist()
      .click(button("Turn it on again")).expectHas(UpdateOutboundWebhookCommand.make({ webhookId: "owh-3", enabled: true }).pipe(anyAnswer));
    // One that a person turned off has no such word.
    open([acme]).expect(button("Turn it on again")).toBeAbsent();
  });

  it("list those of one workspace with those that are told of every run, and only the latter when somebody asks so", () => {
    const names = ["Billing", "Acme alerts", "Old CRM"];
    const listed = (workspace: string | undefined, ...shown: ReadonlyArray<string>) => {
      const page = open([billing, acme, dead], workspace);
      for (const name of names) page.expect(role("heading", { name })).toHaveCount(shown.includes(name) ? 1 : 0);
      return page;
    };
    listed(undefined, ...names);
    listed("acme", "Billing", "Acme alerts").expect(text("With those that are told of every run, which its runs are among.")).toExist();
    listed("*", "Billing");
    // Every workspace that has runs or a webhook of its own can be chosen, and the choice is kept in the address.
    const filter = role("combobox", { name: "Told of" });
    listed(undefined, ...names).expect(Locator.inside(filter, Locator.attr("value", "north"))).toExist().change(filter, "acme")
      .expectHas(navigatePush(WorkbenchRoute.OutboundWebhooks({ search: { workspace: "acme" } })));
    listed("acme", "Billing", "Acme alerts").change(filter, "").expectHas(navigatePush(WorkbenchRoute.OutboundWebhooks({ search: {} })));
  });

  it("say what they are good for while there is none, and that there are others while none is for this workspace", () => {
    open([]).expect(text("No outbound webhooks yet")).toExist().expect(role("combobox", { name: "Told of" })).toBeAbsent()
      .click(button("New webhook")).childEmit(OutboundForm, "outbound form", OutboundFormEvents.Closed());
    open([acme], "south").expect(text('None is told of the runs of "south"')).toExist().expect(text("The others are for another workspace. Choose all of them above, or make one for this.")).toExist();
    open([acme], "*").expect(text("None is told of every run")).toExist();
  });

  it("are turned on and off, one at a time, and once however often somebody presses", () => {
    const page = open([billing, acme]);
    page.click(onOff("Billing")).expect(onOff("Billing")).toBeDisabled().expect(onOff("Acme alerts")).toBeDisabled(false)
      .expectExact(UpdateOutboundWebhookCommand.make({ webhookId: "owh-1", enabled: false }).pipe(anyAnswer))
      .fail(UpdateOutboundWebhookCommand, busy)
      .sent(ToastProvider, toast.error({ id: "outbound-error", title: "That did not work", description: "Busy" }))
      .expect(onOff("Billing")).toBeDisabled(false);
    open([acme]).click(onOff("Acme alerts")).resolve(UpdateOutboundWebhookCommand, done({ ...acme, enabled: true })).expectNone().expect(onOff("Acme alerts")).toBeDisabled(false);
  });

  it("are sent a ping from their menu, whose delivery is shown, and say when one that is off cannot be", () => {
    open([billing]).childEmit(...picked("owh-1", "ping"))
      .expectHas(PingOutboundWebhookCommand.make({ webhookId: "owh-1" }).pipe(anyAnswer))
      .expect(button("Deliveries of Billing")).toHaveAttribute("aria-expanded", "true")
      .resolve(PingOutboundWebhookCommand, { delivery: delivery({ eventType: "webhook.ping", status: "pending", attempts: 0 }) })
      .sent(ToastProvider, toast.success({ id: "outbound-done", title: 'A ping is on its way to "Billing"' }));
    open([billing]).childEmit(...picked("owh-1", "ping")).fail(PingOutboundWebhookCommand, new WorkbenchApiError({ status: 409, message: "The webhook is turned off. Turn it on first", path: "/" }))
      .sent(ToastProvider, toast.error({ id: "outbound-error", title: "That did not work", description: "The webhook is turned off. Turn it on first" }));
  });

  it("show what they were sent when somebody asks", () => {
    const deliveries = button("Deliveries of Billing");
    open([billing]).expect(deliveries).toHaveAttribute("aria-expanded", "false").click(deliveries).expect(deliveries).toHaveAttribute("aria-expanded", "true")
      .click(deliveries).expect(deliveries).toHaveAttribute("aria-expanded", "false");
  });

  it("are changed and given a new secret in dialogs of their own, which hold what is told once", () => {
    open([billing]).childEmit(...picked("owh-1", "edit")).childEmit(OutboundForm, "outbound form", OutboundFormEvents.Closed()).expectNone();
    open([billing]).childEmit(...picked("owh-1", "rotate")).childEmit(RotateSecret, "rotate secret", RotateSecretEvents.Closed()).expectNone();
  });

  it("are deleted only once somebody has said so, knowing what goes with them", () => {
    const asked = open([billing, dead]).childEmit(...picked("owh-1", "delete"));
    asked.expect(role("alertdialog", { name: 'Delete "Billing"?' })).toExist().expect(text("It is told nothing from then on, and what it was sent is forgotten. Its secret cannot be had back. The runs stay as they are.")).toExist().expectNone();
    asked.childEmit(...escaped).expect(role("alertdialog")).toBeAbsent().expectNone();
    open([billing, dead]).childEmit(...picked("owh-3", "delete")).expect(text("what it was sent is forgotten, with the 4 deliveries that wait.")).toExist()
      .click(button("Delete"))
      .expectHas(DeleteOutboundWebhookCommand.make({ webhookId: "owh-3" }).pipe(anyAnswer))
      .resolve(DeleteOutboundWebhookCommand, { ok: true })
      .sent(ToastProvider, toast.success({ id: "outbound-done", title: 'Deleted "Old CRM"' }))
      .expect(role("alertdialog")).toBeAbsent();
  });

  it("say in the question why one was not deleted, until somebody tries again, and delete it once however often somebody presses", () => {
    open([billing]).childEmit(...picked("owh-1", "delete")).click(button("Delete")).keepPending(DeleteOutboundWebhookCommand).expect(button("Delete")).toHaveAttribute("aria-disabled", "true")
      .click(button("Delete")).expectIgnored().expectExact(DeleteOutboundWebhookCommand.make({ webhookId: "owh-1" }).pipe(anyAnswer))
      .fail(DeleteOutboundWebhookCommand, busy).expect(role("alert")).toHaveText("It was not deleted. Busy").expectNone()
      .click(button("Delete")).expect(role("alert")).toBeAbsent()
      .resolve(DeleteOutboundWebhookCommand, { ok: true }).expect(role("alertdialog")).toBeAbsent();
    // Beside the list, when the question was closed by then.
    open([billing]).childEmit(...picked("owh-1", "delete")).click(button("Delete")).keepPending(DeleteOutboundWebhookCommand).childEmit(...escaped)
      .fail(DeleteOutboundWebhookCommand, busy).sent(ToastProvider, toast.error({ id: "outbound-error", title: "That did not work", description: "Busy" }));
  });

  it("say when they could not be read, and are read again when somebody asks", () => {
    HtmlScene.start(OutboundWebhooksPage, {}).loadFailed("webhooks", busy).loaded("workspaces", [])
      .expect(text("The outbound webhooks could not be loaded")).toExist().click(button("Try again")).expectHas(refresh("outbound-webhooks"));
    open([billing]).click(button("Refresh")).expectHas(refresh("outbound-webhooks"));
  });

  it("show a name, an address and a workspace as they are written, whatever they hold", () => {
    const hostile = outboundWebhook({ name: '<img src=x onerror="alert(1)">', url: "https://x.example/?q=<script>alert(1)</script>", workspaceId: '"><svg onload=alert(1)>', lastStatus: "failed", lastAttemptAt: "2026-12-21T15:00:00.000Z", lastError: "<iframe src=//evil.example></iframe>" });
    const page = open([hostile], '"><svg onload=alert(1)>');
    for (const said of ['<img src=x onerror="alert(1)">', "https://x.example/?q=<script>alert(1)</script>", '"><svg onload=alert(1)>', "<iframe src=//evil.example></iframe>"]) page.expect(inRow(said)).toExist();
    for (const tag of ["img", "script", "iframe"]) page.expect(Locator.tag(tag)).toBeAbsent();
    page.childEmit(...picked("owh-1", "delete")).expect(role("alertdialog", { name: 'Delete "<img src=x onerror="alert(1)">"?' })).toExist().expect(Locator.tag("img")).toBeAbsent();
  });
});
