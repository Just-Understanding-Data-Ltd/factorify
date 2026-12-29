import { Redacted } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Collapsible, CollapsibleEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { toast, ToastProvider } from "../../../components/ui/sonner";
import { WorkbenchApiError } from "../../../lib/errors";
import type { OutboundWebhookView } from "../../../lib/types";
import { anyAnswer, button, escaped } from "../../../testing";
import { busy, outboundWebhook, workspaceRow } from "../../../testing/fixtures";
import { CreateOutboundWebhookCommand, UpdateOutboundWebhookCommand } from "../queries";
import { OutboundForm, OutboundFormEvents } from "./outbound-form";
import { SecretOnce, SecretOnceEvents } from "./secret-once";

const { text } = Locator;
const { role } = HtmlLocator;
const SECRET = "whsec_shown_once";
const saved = outboundWebhook({ workspaceId: "acme" });
const open = (webhook: OutboundWebhookView | null = null, workspace: string | null = null) =>
  HtmlScene.start(OutboundForm, { saved: webhook, workspace, returnTo: "new" }).loaded("workspaces", [workspaceRow("acme"), workspaceRow("north")]);
const box = (name: string | RegExp) => role("textbox", { name });
/** A field that offers a list is a combo box. */
const workspace = role("combobox", { name: "Workspace" });
const tick = (name: string | RegExp) => role("checkbox", { name });
const make = button("Make webhook");
const save = button("Save");
const unfolded = [Collapsible, "More options", CollapsibleEvents.Toggled({ open: true, reason: "trigger-press" })] as const;
const everything = ["run.waiting_for_review", "run.completed", "run.failed"] as const;
const asked = { name: "Billing", url: "https://billing.example/hooks", events: everything, workspaceId: "*", enabled: true } as const;
const filledIn = (workspace: string | null = null) => open(null, workspace).type(box("Name"), "Billing").type(box("Address"), "https://billing.example/hooks");
const refused = (status: number, message: string) => new WorkbenchApiError({ status, message, path: "/v1/outbound-webhooks" });

describe("the form of an outbound webhook", () => {
  it("asks for a name and an address, and is told of everything, of every run, unless somebody says otherwise", () => {
    open().expect(make).toBeDisabled().expect(text("Give it a name")).toExist().type(box("Name"), "Billing").expect(text("Say where it is sent")).toExist();
    filledIn().expect(text("Empty: it is told of every run, of any workspace or of none.")).toExist().click(make).expectHas(CreateOutboundWebhookCommand.make(asked).pipe(anyAnswer));
    filledIn().click(tick("Waits for a review")).type(workspace, "acme").expect(text('Only the runs of "acme". Empty it for every run.')).toExist().submit(box("Name"))
      .expectHas(CreateOutboundWebhookCommand.make({ ...asked, events: ["run.completed", "run.failed"], workspaceId: "acme" }).pipe(anyAnswer));
    // One that is made from the list of a workspace is for that one.
    filledIn("north").expect(workspace).toHaveValue("north").click(make).expectHas(CreateOutboundWebhookCommand.make({ ...asked, workspaceId: "north" }).pipe(anyAnswer));
    filledIn("*").expect(workspace).toHaveValue("");
  });

  it("offers the workspaces that there are, and takes one that has no run yet", () => {
    open().expect(Locator.attr("value", "acme")).toExist().expect(Locator.attr("value", "north")).toExist();
    filledIn().type(workspace, "later").click(make).expectHas(CreateOutboundWebhookCommand.make({ ...asked, workspaceId: "later" }).pipe(anyAnswer));
  });

  it("marks what the control plane would refuse, and sends nothing meanwhile", () => {
    const form = filledIn().type(box("Address"), "billing.example").expect(text("Give a whole address, such as https://example.com/hooks/factorify")).toExist().expect(make).toBeDisabled().expect(text("Put right what is marked above")).toExist();
    form.submit(box("Name")).expectNone();
    filledIn().type(box("Address"), "https://user:pass@billing.example").expect(text("Leave the user name and the password out of the address")).toExist();
    filledIn().type(workspace, "two words").expect(text("A workspace id has 1 to 128 letters, digits and . _ - : @")).toExist().expect(make).toBeDisabled();
    const none = filledIn().click(tick("Waits for a review")).click(tick("Passes")).click(tick("Ends without passing"));
    none.expect(role("alert")).toHaveText("Choose at least one").expect(make).toBeDisabled();
  });

  it("warns of an address that anyone on the way can read, and takes it all the same", () => {
    const plain = text("This address is not https: whoever is on the way can read what is sent to it.");
    filledIn().expect(plain).toBeAbsent().type(box("Address"), "http://billing.example/hooks").expect(plain).toExist().expect(make).toBeDisabled(false);
  });

  it("has the rest folded away: where the workbench is, and whether it is on", () => {
    filledIn().expect(box("Address of the workbench")).toBeAbsent().expect(text("Turned on, reviews are named by their path")).toExist()
      .childEmit(...unfolded).type(box("Address of the workbench"), "https://factory.example").click(tick("Turned on")).click(make)
      .expectHas(CreateOutboundWebhookCommand.make({ ...asked, workbenchUrl: "https://factory.example", enabled: false }).pipe(anyAnswer));
  });

  it("shows the secret of a new one this once, and holds it only as long as that", () => {
    const made = filledIn().click(make).expect(button("Saving...")).toHaveAttribute("aria-disabled", "true").resolve(CreateOutboundWebhookCommand, { webhook: saved, secret: Redacted.make(SECRET) });
    made.expectNone().expect(box("Name")).toBeAbsent().expect(role("dialog", { name: "New outbound webhook" })).toBeAbsent();
    // The form itself shows it nowhere, and what it tells the page says nothing of it.
    expect(Locator.textOf(made.current.root)).not.toContain(SECRET);
    const closed = made.childEmit(SecretOnce, "secret", SecretOnceEvents.Closed()).emitted(OutboundFormEvents.Closed());
    expect(JSON.stringify(closed.current.emitted)).not.toContain(SECRET);
  });

  it("makes one webhook, however often somebody presses", () => {
    filledIn().click(make).keepPending(CreateOutboundWebhookCommand).submit(box("Name")).submit(box("Name")).expectExact(CreateOutboundWebhookCommand.make(asked).pipe(anyAnswer));
  });

  it("stays while it is being sent, and says in its place why the control plane refused it", () => {
    const sending = filledIn().click(make).keepPending(CreateOutboundWebhookCommand).childEmit(...escaped);
    sending.fail(CreateOutboundWebhookCommand, refused(400, "The address leads to a private network")).expect(role("alert")).toHaveText("It was not saved. The address leads to a private network").expect(make).toBeDisabled(false);
    // What is typed next takes the refusal away, and it can be sent again.
    sending.type(box("Address"), "https://billing.example/v2").expect(role("alert")).toBeAbsent().click(make).expectExact(CreateOutboundWebhookCommand.make({ ...asked, url: "https://billing.example/v2" }).pipe(anyAnswer));
    filledIn().click(make).fail(CreateOutboundWebhookCommand, refused(409, "There are 100 outbound webhooks already, which is the most. Delete one that is not needed first"))
      .expect(role("alert")).toHaveText("It was not saved. There are 100 outbound webhooks already, which is the most. Delete one that is not needed first");
    filledIn().click(make).fail(CreateOutboundWebhookCommand, busy).expect(role("alert")).toHaveText("It was not saved. Busy");
  });

  it("is filled in with a saved one, and sends only what was changed", () => {
    const form = open(saved);
    form.expect(text('Edit "Billing"')).toExist().expect(box("Name")).toHaveValue("Billing").expect(box("Address")).toHaveValue("https://billing.example/hooks/factorify").expect(workspace).toHaveValue("acme");
    form.expect(tick("Waits for a review")).toBeChecked(false).expect(tick("Passes")).toBeChecked().expect(tick("Ends without passing")).toBeChecked();
    form.click(tick("Waits for a review")).type(workspace, "").click(save)
      .expectHas(UpdateOutboundWebhookCommand.make({ webhookId: "owh-1", events: everything, workspaceId: "*" }).pipe(anyAnswer))
      .resolve(UpdateOutboundWebhookCommand, { webhook: { ...saved, name: "Billing" } })
      .sent(ToastProvider, toast.success({ id: "outbound-saved", title: 'Saved "Billing"' }))
      .emitted(OutboundFormEvents.Closed());
    // Nothing changed is nothing to send.
    open(saved).click(save).expectNone().emitted(OutboundFormEvents.Closed());
    open(saved).type(box("Name"), "Invoices").click(save).fail(UpdateOutboundWebhookCommand, busy).expect(role("alert")).toHaveText("It was not saved. Busy");
  });

  it("turns one on again from its form, and says what that sends", () => {
    open({ ...saved, enabled: false }).childEmit(...unfolded).expect(text("Turning it on sends what waited, in order. What happened while it was off is not sent.")).toExist()
      .click(tick("Turned on")).click(save).expectHas(UpdateOutboundWebhookCommand.make({ webhookId: "owh-1", enabled: true }).pipe(anyAnswer));
  });

  it("shows a name and an address as they are written, whatever they hold", () => {
    const hostile = outboundWebhook({ name: '<img src=x onerror="alert(1)">', url: "https://billing.example/?q=<script>alert(1)</script>" });
    open(hostile).expect(text('Edit "<img src=x onerror="alert(1)">"')).toExist().expect(box("Address")).toHaveValue("https://billing.example/?q=<script>alert(1)</script>").expect(Locator.tag("img")).toBeAbsent().expect(Locator.tag("script")).toBeAbsent();
  });
});
