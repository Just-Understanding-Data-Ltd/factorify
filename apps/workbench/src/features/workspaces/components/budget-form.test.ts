import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../../components/ui/sonner";
import { WorkbenchApiError } from "../../../lib/errors";
import type { WorkspaceBudget } from "../../../lib/types";
import { anyAnswer, button, escaped } from "../../../testing";
import { budget, busy } from "../../../testing/fixtures";
import { ChangeWorkspaceBudgetCommand } from "../queries";
import { BudgetForm, BudgetFormEvents } from "./budget-form";

const { text } = Locator;
const { role } = HtmlLocator;
const acme = budget("acme", { monthlyUsdCap: 50, perRunUsdCap: 2, maxConcurrentRuns: 3 });
const open = (saved: WorkspaceBudget | null = acme, workspaceId: string | null = null, taken: ReadonlyArray<string> = ["acme"]) =>
  HtmlScene.start(BudgetForm, { saved, workspaceId, taken, returnTo: "new-budget", savedTo: "new-budget" });
const box = (name: string | RegExp) => role("textbox", { name });
const monthly = box("Monthly cap, in dollars");
const perRun = box("Cap for one run, in dollars");
const atOnce = box("Runs at once");
const save = button("Save");
const set = button("Set budget");
const changed = (change: object) => ChangeWorkspaceBudgetCommand.make({ workspaceId: "acme", ...change }).pipe(anyAnswer);
const answer = (over: Partial<WorkspaceBudget> = {}) => ({ workspaceId: "acme", budget: { ...acme, ...over } });
const refused = (status: number, message: string) => new WorkbenchApiError({ status, message, path: "/v1/workspaces/acme/budget" });

describe("the form of a budget", () => {
  it("is filled in with the limits that a workspace has, and sends only those that were changed", () => {
    const form = open();
    form.expect(role("dialog", { name: 'Budget of "acme"' })).toExist().expect(monthly).toHaveValue("50").expect(perRun).toHaveValue("2").expect(atOnce).toHaveValue("3").expect(box("Workspace")).toBeAbsent();
    form.type(monthly, "80").click(save).expectHas(changed({ monthlyUsdCap: 80 })).expect(button("Saving...")).toHaveAttribute("aria-disabled", "true")
      .resolve(ChangeWorkspaceBudgetCommand, answer({ monthlyUsdCap: 80 }))
      .sent(ToastProvider, toast.success({ id: "budget-saved", title: 'Saved the budget of "acme"' }))
      .emitted(BudgetFormEvents.Closed());
    // Nothing changed is nothing to send.
    open().click(save).expectNone().emitted(BudgetFormEvents.Closed());
    open().type(monthly, "50.00").submit(monthly).expectNone().emitted(BudgetFormEvents.Closed());
  });

  it("takes a limit off when its field is emptied, but not the last one", () => {
    open().type(perRun, "").type(atOnce, "").click(save).expectHas(changed({ perRunUsdCap: null, maxConcurrentRuns: null }));
    open().type(monthly, "").type(perRun, "").type(atOnce, "").expect(save).toBeDisabled().expect(text("A budget has at least one limit. To have none, remove the budget instead.")).toExist().submit(monthly).expectNone();
  });

  it("takes 0 as a cap of nothing, and says what that means before it is saved", () => {
    const nothing = text("A cap of 0 lets nothing start, in any month, until it is raised.");
    open().expect(nothing).toBeAbsent().type(monthly, "0").expect(nothing).toExist().click(save).expectHas(changed({ monthlyUsdCap: 0 }));
    open().type(perRun, "0.00").expect(text("With 0, no step of a run begins.")).toExist().click(save).expectHas(changed({ perRunUsdCap: 0 }));
    // Runs at once has no nothing: that is what the caps are for.
    open().type(atOnce, "0").expect(text("At least 1. Leave it empty for no limit")).toExist().expect(save).toBeDisabled();
  });

  it("marks what the control plane would refuse, under its field, and sends nothing meanwhile", () => {
    const form = open().type(monthly, "fifty").expect(text("Give dollars as a number, such as 50 or 12.50")).toExist().expect(monthly).toHaveAttribute("aria-invalid", "true").expect(save).toBeDisabled();
    form.expect(text("Put right what is marked above")).toExist().submit(monthly).expectNone();
    open().type(monthly, "-5").expect(text("Give dollars as a number, such as 50 or 12.50")).toExist();
    open().type(monthly, "2000000000").expect(text("At most $1,000,000,000")).toExist();
    open().type(perRun, "0.000001").expect(text("An amount is counted to a thousandth of a cent, so it has at most 5 decimals")).toExist();
    open().type(atOnce, "2.5").expect(text("Give a whole number, such as 3")).toExist();
    open().type(atOnce, "10001").expect(text("At most 10,000")).toExist();
    // What is put right can be sent.
    form.type(monthly, "$1,250.75").expect(text("Give dollars as a number, such as 50 or 12.50")).toBeAbsent().click(save).expectHas(changed({ monthlyUsdCap: 1250.75 }));
  });

  it("gives a workspace its first budget, by the name of its row or by one that is typed", () => {
    open(null, "north").expect(role("dialog", { name: 'Set a budget for "north"' })).toExist().expect(box("Workspace")).toBeAbsent().expect(set).toBeDisabled().expect(text("Give at least one limit")).toExist()
      .type(monthly, "25").click(set).expectHas(ChangeWorkspaceBudgetCommand.make({ workspaceId: "north", monthlyUsdCap: 25 }).pipe(anyAnswer));
    const any = open(null, null).expect(role("dialog", { name: "Set a budget" })).toExist().type(atOnce, "2");
    any.expect(set).toBeDisabled().expect(text("Name the workspace")).toExist();
    any.type(box("Workspace"), "two words").expect(text("A workspace id has 1 to 128 letters, digits and . _ - : @")).toExist().expect(set).toBeDisabled();
    any.type(box("Workspace"), "acme").expect(text("It has a budget already. Change that one in the list")).toExist().expect(set).toBeDisabled();
    any.type(box("Workspace"), " later ").click(set).expectHas(ChangeWorkspaceBudgetCommand.make({ workspaceId: "later", maxConcurrentRuns: 2 }).pipe(anyAnswer));
  });

  it("saves once, however often somebody presses, and stays until there is an answer", () => {
    open().type(monthly, "80").click(save).keepPending(ChangeWorkspaceBudgetCommand).submit(monthly).submit(monthly).expectExact(changed({ monthlyUsdCap: 80 }))
      .childEmit(...escaped).expect(role("dialog")).toExist();
  });

  it("says in its place why the control plane refused it, until something is changed", () => {
    const sent = open().type(monthly, "80").click(save).fail(ChangeWorkspaceBudgetCommand, refused(400, "monthlyUsdCap is at most 1000000000"));
    sent.expect(role("alert")).toHaveText("It was not saved. monthlyUsdCap is at most 1000000000").expect(save).toBeDisabled(false).expect(monthly).toHaveValue("80");
    sent.type(monthly, "90").expect(role("alert")).toBeAbsent().click(save).expectExact(changed({ monthlyUsdCap: 90 }));
    for (const [status, why] of [[402, "The budget of acme is spent"], [409, "Somebody else changed it"], [500, "Busy"], [0, "Network error calling /v1/workspaces/:workspaceId/budget: Failed to fetch"]] as const) {
      open().type(monthly, "80").click(save).fail(ChangeWorkspaceBudgetCommand, refused(status, why)).expect(role("alert")).toHaveText(`It was not saved. ${why}`);
    }
    open().type(monthly, "80").click(save).fail(ChangeWorkspaceBudgetCommand, busy).childEmit(...escaped).emitted(BudgetFormEvents.Closed());
  });

  it("shows a name and a refusal as they are written, whatever they hold", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    open(budget(hostile), null).expect(role("dialog", { name: `Budget of "${hostile}"` })).toExist().expect(Locator.tag("img")).toBeAbsent()
      .type(monthly, "80").click(save).fail(ChangeWorkspaceBudgetCommand, refused(400, "<script>alert(2)</script>"))
      .expect(role("alert")).toHaveText("It was not saved. <script>alert(2)</script>").expect(Locator.tag("script")).toBeAbsent();
  });
});
