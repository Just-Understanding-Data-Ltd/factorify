import { Redacted } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { anyAnswer, button, escaped } from "../../../testing";
import { busy, outboundWebhook } from "../../../testing/fixtures";
import { RotateOutboundSecretCommand } from "../queries";
import { RotateSecret, RotateSecretEvents } from "./rotate-secret";
import { SecretOnce, SecretOnceEvents } from "./secret-once";

const { text } = Locator;
const { role } = HtmlLocator;
const SECRET = "whsec_the_new_one";
const billing = outboundWebhook();
const open = () => HtmlScene.start(RotateSecret, { webhook: billing, returnTo: "actions-owh-1" });
const rotate = button("Rotate secret");

describe("giving an outbound webhook a new secret", () => {
  it("asks first, and says what stops working", () => {
    open().expect(role("alertdialog", { name: 'Rotate the secret of "Billing"?' })).toExist()
      .expect(text("The secret that it has now (whsec_ab••••9f) stops signing at once, and cannot be had back.")).toExist().expectNone()
      .childEmit(...escaped).emitted(RotateSecretEvents.Closed());
  });

  it("shows the new one this once, and holds it only as long as that", () => {
    const rotated = open().click(rotate).expectHas(RotateOutboundSecretCommand.make({ webhookId: "owh-1" }).pipe(anyAnswer))
      .resolve(RotateOutboundSecretCommand, { webhook: billing, secret: Redacted.make(SECRET) });
    rotated.expectNone().expect(role("alertdialog")).toBeAbsent();
    const closed = rotated.childEmit(SecretOnce, "secret", SecretOnceEvents.Closed()).emitted(RotateSecretEvents.Closed());
    // What it tells the page says nothing of the secret.
    expect(JSON.stringify(closed.current.emitted)).not.toContain(SECRET);
  });

  it("rotates once, however often somebody presses, and stays until the answer that alone tells the new secret", () => {
    open().click(rotate).keepPending(RotateOutboundSecretCommand).expect(button("Rotating...")).toHaveAttribute("aria-disabled", "true")
      .click(button("Rotating...")).expectIgnored().expectExact(RotateOutboundSecretCommand.make({ webhookId: "owh-1" }).pipe(anyAnswer))
      .childEmit(...escaped).expect(role("alertdialog")).toExist();
  });

  it("says why it was not done, with the secret that it had, until somebody tries again", () => {
    open().click(rotate).fail(RotateOutboundSecretCommand, busy).expect(role("alert")).toHaveText("It has the secret that it had. Busy")
      .click(rotate).expect(role("alert")).toBeAbsent().expectExact(RotateOutboundSecretCommand.make({ webhookId: "owh-1" }).pipe(anyAnswer));
  });
});
