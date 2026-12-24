import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { conversationPage, navigatePush, runPage } from "../../lib/routes";
import type { FactoryRow, NotificationRow, Supervision } from "../../lib/types";
import { anyAnswer, button, link } from "../../testing";
import { busy, factoryRow, notification, supervision } from "../../testing/fixtures";
import { DismissCommand } from "../notifications/queries";
import { FactoryPage } from "./factory-page";
import { EndSupervisorCommand, LookNowCommand, StartFactoryCommand, StopFactoryCommand, TurnSupervisorCommand } from "./queries";

const { attr, text } = Locator;
const { label, role } = HtmlLocator;
const section = (name: string) => role("region", { name });
const factoryId = "articles";
const now = Date.parse("2026-12-23T03:20:00Z");

const open = ({ factory, supervisor, told = [] }: { readonly factory?: Partial<FactoryRow>; readonly supervisor?: Partial<Supervision>; readonly told?: ReadonlyArray<NotificationRow> } = {}) =>
  HtmlScene.start(FactoryPage, { factoryId })
    .loaded("factories", [factoryRow("clips"), factoryRow(factoryId, { name: "Articles", workflow_name: "article", workflow_version: 2, ...factory })])
    .loaded("supervision", supervision(supervisor))
    .loaded("notifications", told)
    .subscription("workbench/FactoryClock", { _tag: "Ticked", now });

const stop = { by: "supervisor", reason: "Two outfits in one film", at: "2026-12-23T03:00:00Z", changed: "The outfit is chosen once (commit abc1234)\nCaptions keep numbers together", trialRunId: "run_9" } as const;

describe("a factory", () => {
  it("is stopped and started by a person", () => {
    open().click(button("Stop the factory")).expectHas(StopFactoryCommand.make({ factoryId }).pipe(anyAnswer)).expect(button("Stop the factory")).toBeDisabled();
    open({ factory: { stopped: stop } }).expect(button("Stop the factory")).toBeAbsent().click(button("Start the factory")).expectHas(StartFactoryCommand.make({ factoryId }).pipe(anyAnswer));
    open().click(button("Stop the factory")).fail(StopFactoryCommand, busy).sent(ToastProvider, toast.error({ id: "factory", title: "That did not work", description: "Busy" })).expect(button("Stop the factory")).toBeDisabled(false);
  });

  it("says why it is stopped, what was changed since and which run is to show that this holds", () => {
    const stopped = role("status", { name: "Stopped" });
    open().expect(stopped).toBeAbsent();
    open({ factory: { stopped: stop } })
      .expect(stopped).toHaveText(/Stopped by its supervisor\s*20 minutes ago\s*Two outfits in one film\. What is under way goes on, and what waits is not started\..*The outfit is chosen once \(commit abc1234\)\s*Captions keep numbers together/)
      .click(link("See that run")).expectHas(navigatePush(runPage("run_9")));
    open({ factory: { stopped: { ...stop, by: "operator", reason: "", changed: null, trialRunId: null } } })
      .expect(stopped).toHaveText(/Stopped by a person.*Its supervisor leaves it stopped until you start it\./)
      .expect(text("Changed in its code since:")).toBeAbsent().expect(link("See that run")).toBeAbsent();
  });

  it("that is not there is missed in words", () => {
    HtmlScene.start(FactoryPage, { factoryId: "gone" }).loaded("factories", [factoryRow(factoryId)]).expect(text('There is no factory "gone"')).toExist();
  });
});

describe("its supervisor", () => {
  const panel = section("Supervisor");
  const message = label("Message to the supervisor");

  it("looks now, with what is typed for it", () => {
    open().expect(panel).toHaveText(/Looks again in 20 minutes.*Looks every 30 minutes, with Claude Code, opus\./).click(button("Look now")).expectHas(LookNowCommand.make({ factoryId }).pipe(anyAnswer));
    open()
      .type(message, "  Take the outfit change back ")
      .click(button("Send, and look now")).expectHas(LookNowCommand.make({ factoryId, message: "Take the outfit change back" }).pipe(anyAnswer))
      .resolve(LookNowCommand, supervision({ doing: "It waits for a worker." }))
      .expect(message).toHaveValue("");
    // What was typed is not lost.
    open().type(message, "Look at the captions").click(button("Send, and look now")).fail(LookNowCommand, busy).expect(message).toHaveValue("Look at the captions");
  });

  it("keeps all of a message that is too long for it, and says so", () => {
    const long = "word ".repeat(820).trim();
    const tooLong = text("This has 4099 characters, and it takes 4000 at a time.");
    open()
      .type(message, long)
      .expect(message).toHaveValue(long)
      .expect(attr("maxlength", "4000")).toBeAbsent()
      .expect(tooLong).toExist()
      .expect(button("Send, and look now")).toBeDisabled()
      .type(message, long.slice(0, 4000))
      .expect(tooLong).toBeAbsent()
      .click(button("Send, and look now")).expectHas(LookNowCommand.make({ factoryId, message: long.slice(0, 4000).trim() }).pipe(anyAnswer));
  });

  it("is ended in the middle of its work, and only then", () => {
    open().expect(button("End it")).toBeAbsent();
    open({ supervisor: { doing: "Step look-1 has run for 4 minutes." } }).expect(panel).toHaveText(/At work\s*Step look-1 has run for 4 minutes\./).click(button("End it")).expectHas(EndSupervisorCommand.make({ factoryId }).pipe(anyAnswer));
    open({ supervisor: { doing: "Step look-1 has run for 4 minutes.", isEnding: true } }).expect(button("End it")).toBeAbsent().expect(button("Look now")).toBeDisabled();
  });

  it("is kept away, and comes back", () => {
    open().click(role("switch", { name: "Supervisor" })).expectHas(TurnSupervisorCommand.make({ factoryId, on: false }).pipe(anyAnswer));
    open({ supervisor: { isOn: false, nextLookAt: null } }).expect(panel).toHaveText(/Turned off/).click(role("switch", { name: "Supervisor" })).expectHas(TurnSupervisorCommand.make({ factoryId, on: true }).pipe(anyAnswer));
  });

  it("has told what came of each look, with the way to its conversation", () => {
    const looks = [{ at: "2026-12-23T02:05:00Z", found: "All six are right." }, { at: "2026-12-23T02:25:00Z", found: "One has two outfits.\nI stopped the factory." }];
    const launch = { runId: "run_1", status: "passed", startedAt: "2026-12-23T02:00:00Z", endedAt: "2026-12-23T02:30:00Z", costMillicents: 0, looks };
    open().expect(section("What it found")).toBeAbsent();
    open({ supervisor: { launches: [{ ...launch, runId: "run_2", status: "running", endedAt: null, looks: [] }, launch] } })
      .expect(section("What it found")).toHaveText(/Under way.*It has said nothing of a look yet\..*1 hour ago\s*Done after 30m 0s.*All six are right\..*One has two outfits\.\s*I stopped the factory\./)
      .expect(link("Conversation")).toHaveCount(2);
    open({ supervisor: { launches: [launch] } }).click(link("Conversation")).expectHas(navigatePush(conversationPage({ runId: "run_1", stageId: null, sessionId: "run_1:standing" })));
  });

  it("is named as missing where the code has none", () => {
    open({ supervisor: { settings: null, nextLookAt: null } }).expect(panel).toHaveText(/Nobody looks after this factory/).expect(button("Look now")).toBeAbsent();
  });

  it("that cannot be read leaves the factory in view", () => {
    HtmlScene.start(FactoryPage, { factoryId }).loaded("factories", [factoryRow(factoryId, { name: "Articles" })]).loadFailed("supervision", busy).expect(text("Articles")).toExist().expect(text("Not all of this could be read")).toExist();
  });
});

it("a factory has what was told of it", () => {
  open({ told: [notification({ factory_id: factoryId, title: "It needs you" })] })
    .expect(link("The factory")).toBeAbsent()
    .expect(section("Notifications")).toHaveText(/It needs you/)
    .click(button("Dismiss")).expectHas(DismissCommand.make({ alertId: "alert-1" }).pipe(anyAnswer));
  open().expect(section("Notifications")).toBeAbsent();
});

it("asks for what is about the factory that it shows, and nothing else", () => {
  const asked = HtmlScene.start(FactoryPage, { factoryId }).queryInfo;
  expect(asked.map(({ name, args }) => [name, args])).toEqual([["factories", {}], ["supervision", { factoryId }], ["notifications", { factoryId }]]);
});
