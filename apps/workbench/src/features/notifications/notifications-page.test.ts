import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { factoryPage, navigatePush, runPage } from "../../lib/routes";
import type { NotificationRow } from "../../lib/types";
import { anyAnswer, button, link } from "../../testing";
import { busy, notification } from "../../testing/fixtures";
import { NotificationsPage } from "./notifications-page";
import { DismissAllCommand, DismissCommand } from "./queries";

const { text } = Locator;
const section = (name: string) => HtmlLocator.role("region", { name });
const now = Date.parse("2026-12-23T03:20:00Z");
const open = (...rows: ReadonlyArray<NotificationRow>) =>
  HtmlScene.start(NotificationsPage, {}).loaded("notifications", rows).subscription("workbench/NotificationsClock", { _tag: "Ticked", now });

const started = notification({
  id: "alert-2", kind: "supervisor_started", severity: "info", title: '"Articles" runs again', detail: "It was stopped: Two outfits in one film.\nWhat was changed: The outfit is chosen once.", needs_you: 0, factory_id: "articles", run_id: "run_look", created_at: "2026-12-23T03:00:00Z",
});

describe("the notifications", () => {
  it("say what waits for a person apart from what they are only told", () => {
    open(notification(), started, notification({ id: "alert-3", title: "Seen before", acknowledged: 1 }))
      .expect(section("Needs you")).toHaveText(/Over budget\s*2 hours ago\s*Nothing more is started today\./)
      .expect(section("For you to know")).toHaveText(/"Articles" runs again\s*20 minutes ago.*The outfit is chosen once\..*Seen before/)
      .expect(button("Dismiss")).toHaveCount(1)
      .expect(button("Dismiss all")).toBeAbsent();
  });

  it("lead to the factory, and to what its supervisor did or the run that it is about", () => {
    open(started).click(link("The factory")).expectHas(navigatePush(factoryPage("articles")));
    open(started).click(link("What its supervisor did")).expectHas(navigatePush(runPage("run_look")));
    open(notification({ run_id: "run_1" })).click(link("The run")).expectHas(navigatePush(runPage("run_1")));
    // Our own factories have no page.
    open(notification({ factory_id: "factorify-supervisor" })).expect(link("The factory")).toBeAbsent();
  });

  it("are dismissed one by one or all at once, and say why they were not", () => {
    open(notification()).click(button("Dismiss")).expectHas(DismissCommand.make({ alertId: "alert-1" }).pipe(anyAnswer)).expect(button("Dismiss")).toHaveAttribute("aria-disabled", "true");
    open(notification(), notification({ id: "alert-2" }))
      .click(button("Dismiss all")).fail(DismissAllCommand, busy)
      .sent(ToastProvider, toast.error({ id: "notifications", title: "That did not work", description: "Busy" }))
      .expect(button("Dismiss all")).toBeDisabled(false);
  });

  it("say so when nothing waits, and when nothing was ever told", () => {
    open(started).expect(section("Needs you")).toHaveText(/Nothing waits for you\./);
    open().expect(text("Nothing has happened yet")).toExist().expect(section("Needs you")).toBeAbsent();
  });

  it("fold away what is long past", () => {
    const folded = Locator.tag("details").pipe(Locator.inside(section("For you to know")));
    open(...Array.from({ length: 23 }, (_, index) => ({ ...started, id: `alert-${index}` }))).expect(folded).toHaveText(/^3 more/);
  });
});
