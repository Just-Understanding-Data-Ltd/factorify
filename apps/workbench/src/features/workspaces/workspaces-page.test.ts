import { Head } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { WorkbenchApiError } from "../../lib/errors";
import { refresh } from "../../lib/queries";
import type { WorkspaceBudget, WorkspaceRow as Summary } from "../../lib/types";
import { anyAnswer, button, escaped } from "../../testing";
import { budget, busy, workspaceRow } from "../../testing/fixtures";
import { BudgetForm, BudgetFormEvents } from "./components/budget-form";
import { WorkspaceRow, WorkspaceRowEvents } from "./components/workspace-row";
import { RemoveWorkspaceBudgetCommand } from "./queries";
import { focusAfter, focusOnceRemoved, listed, WorkspacesPage } from "./workspaces-page";

const { text } = Locator;
const { role } = HtmlLocator;
const acme = budget("acme", { monthlyUsdCap: 50, perRunUsdCap: 2, maxConcurrentRuns: 3 });
const later = budget("later", { monthlyUsdCap: 10 });
const open = (workspaces: ReadonlyArray<Summary>, budgets: ReadonlyArray<WorkspaceBudget>, totalCount = budgets.length) =>
  HtmlScene.start(WorkspacesPage, {}).loaded("workspaces", workspaces).loaded("budgets", { budgets, totalCount });
const both = () => open([workspaceRow("north"), workspaceRow("acme")], [acme, later]);
const budgets = { acme, later, north: budget("north", { monthlyUsdCap: null, perRunUsdCap: 4 }) };
const asksToRemove = (workspaceId: keyof typeof budgets) => [WorkspaceRow, workspaceId, WorkspaceRowEvents.AskedToRemove({ budget: budgets[workspaceId] })] as const;
const question = (name: string) => role("alertdialog", { name });

describe("the workspaces", () => {
  it("lists those that have runs, the newest first, and then those that have only a budget so far", () => {
    const [north, runs] = [workspaceRow("north"), workspaceRow("acme")];
    expect(listed([north, runs], [acme, later])).toEqual([
      { workspaceId: "north", summary: north, budget: null },
      { workspaceId: "acme", summary: runs, budget: acme },
      { workspaceId: "later", summary: null, budget: later },
    ]);
    expect(Story.head(both().current)).toEqual([Head.title("Workspaces · Factorify")]);
  });

  it("says what a workspace is while there is none, and sets a budget for one that has no run yet", () => {
    open([], []).expect(text("No workspaces yet")).toExist().expect(text("One is listed here from its first run on, or as soon as you set a budget for it.")).toExist()
      .click(button("Set a budget")).childEmit(BudgetForm, "budget form", BudgetFormEvents.Closed()).expectNone();
  });

  it("opens the form of a budget from a row, and closes it when that is done", () => {
    both().childEmit(WorkspaceRow, "north", WorkspaceRowEvents.AskedToSet({ saved: null })).childEmit(BudgetForm, "budget form", BudgetFormEvents.Closed()).expectNone();
    both().childEmit(WorkspaceRow, "acme", WorkspaceRowEvents.AskedToSet({ saved: acme })).childEmit(BudgetForm, "budget form", BudgetFormEvents.Closed());
  });

  it("gives the focus back to what opened the form, or to the name of the row once a first budget is saved, whose button is gone by then", () => {
    expect(focusAfter(null, null)).toEqual({ returnTo: "new-budget", savedTo: "new-budget" });
    expect(focusAfter("north", null)).toEqual({ returnTo: "set-budget-north", savedTo: "workspace-north" });
    expect(focusAfter("acme", acme)).toEqual({ returnTo: "actions-acme", savedTo: "actions-acme" });
    // Once a budget is removed, its menu is gone: the name of the row has the focus, or the button above when the row went with it.
    expect(focusOnceRemoved("acme", [workspaceRow("north"), workspaceRow("acme")])).toBe("workspace-acme");
    expect(focusOnceRemoved("later", [workspaceRow("north"), workspaceRow("acme")])).toBe("new-budget");
  });

  it("removes a budget only once somebody has said so, knowing what that lets", () => {
    const asked = both().childEmit(...asksToRemove("acme"));
    asked.expect(question('Remove the budget of "acme"?')).toExist()
      .expect(text("It is $50.00 a month, $2.00 a run, 3 at once now. Without a budget it has no limit: its queued runs are started, and nothing is refused for what it has spent. Its runs and what they cost stay.")).toExist()
      .expectNone();
    asked.childEmit(...escaped).expect(role("alertdialog")).toBeAbsent().expectNone();
    both().childEmit(...asksToRemove("later")).click(button("Remove budget"))
      .expectHas(RemoveWorkspaceBudgetCommand.make({ workspaceId: "later" }).pipe(anyAnswer))
      .resolve(RemoveWorkspaceBudgetCommand, { ok: true })
      .sent(ToastProvider, toast.success({ id: "budget-removed", title: '"later" has no budget any more' }))
      .expect(role("alertdialog")).toBeAbsent();
    // The budget that a row shows is the one that is removed, also when the list of budgets does not have it: it may be cut short, or older.
    both().childEmit(...asksToRemove("north")).expect(question('Remove the budget of "north"?')).toExist().expect(text("It is $4.00 a run now.")).toExist()
      .click(button("Remove budget")).expectHas(RemoveWorkspaceBudgetCommand.make({ workspaceId: "north" }).pipe(anyAnswer));
  });

  it("removes once, however often somebody presses, and says in the question why it was not removed", () => {
    both().childEmit(...asksToRemove("acme")).click(button("Remove budget")).keepPending(RemoveWorkspaceBudgetCommand).expect(button("Remove budget")).toHaveAttribute("aria-disabled", "true")
      .click(button("Remove budget")).expectIgnored().expectExact(RemoveWorkspaceBudgetCommand.make({ workspaceId: "acme" }).pipe(anyAnswer))
      .fail(RemoveWorkspaceBudgetCommand, new WorkbenchApiError({ status: 500, message: "The database is locked", path: "/" }))
      .expect(role("alert")).toHaveText("It was not removed. The database is locked").expectNone()
      .click(button("Remove budget")).expect(role("alert")).toBeAbsent().resolve(RemoveWorkspaceBudgetCommand, { ok: true }).expect(role("alertdialog")).toBeAbsent();
    // Beside the list, when the question was closed by then.
    both().childEmit(...asksToRemove("acme")).click(button("Remove budget")).keepPending(RemoveWorkspaceBudgetCommand).childEmit(...escaped)
      .fail(RemoveWorkspaceBudgetCommand, busy).sent(ToastProvider, toast.error({ id: "budget-error", title: "That did not work", description: "Busy" }));
  });

  it("shows the first workspaces of many, and the rest when somebody asks, so that it does not ask for what each has spent all at once", () => {
    const many = Array.from({ length: 34 }, (_, at) => workspaceRow(`team-${at + 1}`));
    const page = open(many, []);
    // A row that is shown can be asked something, which opens the form.
    page.expect(button("Show 4 more")).toExist().click(button("Show 4 more")).expect(button(/Show \d+ more/)).toBeAbsent()
      .childEmit(WorkspaceRow, "team-34", WorkspaceRowEvents.AskedToSet({ saved: null })).childEmit(BudgetForm, "budget form", BudgetFormEvents.Closed());
    both().expect(button(/Show \d+ more/)).toBeAbsent();
  });

  it("says when there are more budgets than were read", () => {
    open([], [acme], 1200).expect(text("There are 1200 budgets, and the first 1 are read. The others hold all the same.")).toExist();
    both().expect(text("The others hold all the same.")).toBeAbsent();
  });

  it("says when the workspaces or the budgets could not be read, and reads them again when somebody asks", () => {
    HtmlScene.start(WorkspacesPage, {}).loadFailed("workspaces", busy).loaded("budgets", { budgets: [], totalCount: 0 })
      .expect(text("The workspaces could not be loaded")).toExist().click(button("Try again")).expectHas(refresh("workspaces"));
    HtmlScene.start(WorkspacesPage, {}).loaded("workspaces", []).loadFailed("budgets", busy).expect(text("The budgets could not be loaded")).toExist();
    both().click(button("Refresh")).expectHas(refresh("workspaces"));
  });
});
