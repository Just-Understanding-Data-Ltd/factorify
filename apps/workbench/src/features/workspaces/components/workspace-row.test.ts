import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Menu, MenuEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { WorkbenchApiError } from "../../../lib/errors";
import { refresh } from "../../../lib/queries";
import { navigatePush, WorkbenchRoute } from "../../../lib/routes";
import type { WorkspaceBudget, WorkspaceRow as Summary, WorkspaceUsage } from "../../../lib/types";
import { button, click, link } from "../../../testing";
import { budget, usage, workspaceRow } from "../../../testing/fixtures";
import { WorkspaceRow, WorkspaceRowEvents } from "./workspace-row";

const { text } = Locator;
const { role } = HtmlLocator;
const limits = budget("acme", { monthlyUsdCap: 50, perRunUsdCap: 2, maxConcurrentRuns: 3 });
const row = (opts: { readonly summary?: Summary | null; readonly budget?: WorkspaceBudget | null; readonly busy?: boolean } = {}) =>
  HtmlScene.start(WorkspaceRow, { workspaceId: "acme", summary: opts.summary === undefined ? workspaceRow("acme", { runs: 12, waitingForPerson: 2 }) : opts.summary, budget: opts.budget === undefined ? limits : opts.budget, busy: opts.busy ?? false });
const spent = (spentUsd: number, over: Partial<WorkspaceUsage> = {}) => usage("acme", { budget: limits, spentUsd, remainingUsd: Math.max(0, 50 - spentUsd), exhausted: spentUsd >= 50, ...over });
const meter = (name: string) => role("meter", { name });
const picked = (action: string) => [Menu, "actions-acme", MenuEvents.Picked({ value: action })] as const;

describe("a workspace in the list", () => {
  it("says what it has spent of its month, how many of its runs run, and what one run may cost", () => {
    const acme = row().loaded("usage", spent(12.4, { activeRuns: 2, runningRuns: 1 }));
    for (const said of ["acme", "Up to $2.00 a run", "$12.40 of $50.00", "25%", "A new month begins on 1 January (UTC)", "1 of 3 running", "33%", "2 under way"]) acme.expect(text(said)).toExist();
    acme.expect(meter("Monthly budget of acme")).toHaveAttributes({ "aria-valuenow": "25", "aria-valuetext": "25% of the monthly budget is spent" });
    acme.expect(meter("Runs at once of acme")).toHaveAttribute("aria-valuetext", "1 of the 3 runs that may run at once is running");
    // Nothing stands in its way, so nothing says so.
    for (const badge of ["Blocked", "Month spent", "At its limit", "Nearly spent"]) acme.expect(text(badge)).toBeAbsent();
  });

  it("warns when the month is nearly spent, in words as well as in colour", () => {
    const near = row().loaded("usage", spent(44.5));
    near.expect(text("Nearly spent")).toExist().expect(text("$5.50 is left of this month's budget. Once it is spent, nothing more is started for it.")).toExist();
    near.expect(meter("Monthly budget of acme")).toHaveAttribute("aria-valuenow", "89");
  });

  it("says when its month is spent, that runs are refused with 402, and when that ends", () => {
    const over = row().loaded("usage", spent(51.2));
    over.expect(text("Month spent")).toExist().expect(text("$51.20 of $50.00")).toExist().expect(text("100%")).toExist();
    over.expect(text("It has spent $51.20 of its monthly budget of $50.00. Nothing more is started for it until the budget is raised or the next month (UTC) begins, on 1 January. Whatever would start a run for it is refused with 402 (budget_exceeded), and its queued runs wait.")).toExist();
    over.expect(meter("Monthly budget of acme")).toHaveAttributes({ "aria-valuenow": "100", "aria-valuetext": "102% of the monthly budget is spent" });
  });

  it("says that a cap of nothing lets nothing start", () => {
    const none = budget("acme", { monthlyUsdCap: 0 });
    row({ budget: none }).loaded("usage", usage("acme", { budget: none, exhausted: true, remainingUsd: 0 }))
      .expect(text("Blocked")).toExist().expect(text("$0.00 of $0.00")).toExist()
      .expect(text("Its monthly budget is $0.00, so nothing is started for it until the budget is raised.")).toExist()
      .expect(meter("Monthly budget of acme")).toHaveAttribute("aria-valuetext", "The monthly budget is $0.00, so nothing may be spent");
  });

  it("says when as many of its runs run as may at once", () => {
    row().loaded("usage", spent(1, { activeRuns: 5, runningRuns: 3 })).expect(text("At its limit")).toExist().expect(text("3 of 3 running")).toExist()
      .expect(text("As many of its runs are running as may at once. The others wait in their queues.")).toExist();
  });

  it("shows what it has spent without a bar while it has no budget, and offers to set one", () => {
    const free = row({ budget: null }).loaded("usage", usage("acme", { spentUsd: 3.25, activeRuns: 1, runningRuns: 1 }));
    for (const said of ["No budget", "$3.25", "No monthly cap", "1 running"]) free.expect(text(said)).toExist();
    free.expect(role("meter")).toBeAbsent().expect(button("Actions for acme")).toBeAbsent().click(button("Set a budget for acme")).emitted(WorkspaceRowEvents.AskedToSet({ saved: null }));
  });

  it("goes by the budget that the usage tells, which is the newer of the two, and that is the one it asks to change or remove", () => {
    const newer = () => row({ budget: null }).loaded("usage", spent(5));
    newer().expect(text("No budget")).toBeAbsent().expect(text("$5.00 of $50.00")).toExist().expect(button("Actions for acme")).toExist();
    // The list of budgets may be cut short or older: what the row shows is what is changed and removed.
    newer().childEmit(...picked("edit")).emitted(WorkspaceRowEvents.AskedToSet({ saved: limits }));
    newer().childEmit(...picked("remove")).emitted(WorkspaceRowEvents.AskedToRemove({ budget: limits }));
    // And one that was removed elsewhere is given a first budget, not changed.
    row().loaded("usage", usage("acme")).click(button("Set a budget for acme")).emitted(WorkspaceRowEvents.AskedToSet({ saved: null }));
  });

  it("counts many runs as they are read", () => {
    const many = budget("acme", { maxConcurrentRuns: 10000 });
    row({ budget: many }).loaded("usage", usage("acme", { budget: many, runningRuns: 1250, activeRuns: 1250 })).expect(text("1,250 of 10,000 running")).toExist()
      .expect(meter("Runs at once of acme")).toHaveAttribute("aria-valuetext", "1,250 of the 10,000 runs that may run at once are running");
  });

  it("leads to its reviews, its runs and its webhooks", () => {
    const acme = row().loaded("usage", spent(0));
    acme.expect(link("2 wait for a review")).toHaveAttribute("href", "/annotate?workspace=acme").expect(link("12 runs")).toHaveAttribute("href", "/workflows?workspace=acme");
    acme.expect(link("Webhooks")).toHaveAttribute("href", "/settings/outbound-webhooks?workspace=acme");
    acme.fire(link("12 runs"), "click", click()).expectHas(navigatePush(WorkbenchRoute.Workflows({ search: { workspace: "acme" } })));
    row({ summary: workspaceRow("acme", { runs: 1, waitingForPerson: 1 }) }).expect(link("1 waits for a review")).toExist().expect(link("1 run")).toExist();
    row({ summary: workspaceRow("acme") }).expect(text("None waits for a review")).toExist().expect(link("None waits for a review")).toBeAbsent();
    // One that has a budget and no run yet.
    row({ summary: null }).expect(text("No runs yet")).toExist().expect(link("Webhooks")).toExist();
  });

  it("changes and removes its budget from its menu, and nothing while something is being done with it", () => {
    row().loaded("usage", spent(0)).childEmit(...picked("edit")).emitted(WorkspaceRowEvents.AskedToSet({ saved: limits }));
    row().loaded("usage", spent(0)).childEmit(...picked("remove")).emitted(WorkspaceRowEvents.AskedToRemove({ budget: limits }));
    row({ budget: null, busy: true }).expect(button("Set a budget for acme")).toBeDisabled();
  });

  it("has a name that can take the focus, for when the button that opened the form of its first budget is gone", () => {
    row().expect(role("heading", { name: "acme" })).toHaveAttributes({ id: "workspace-acme", tabindex: "-1" });
  });

  it("says which factory had what of it, when somebody asks", () => {
    const byFactory = [{ factoryId: "articles", spentUsd: 9.4, runs: 7, activeRuns: 1 }, { factoryId: "clips", spentUsd: 3, runs: 1, activeRuns: 0 }];
    const acme = row().loaded("usage", spent(12.4, { byFactory }));
    acme.expect(text("$9.40 for 7 runs, 1 under way")).toBeAbsent().expect(button("By factory")).toHaveAttribute("aria-expanded", "false")
      .click(button("By factory")).expect(text("$9.40 for 7 runs, 1 under way")).toExist().expect(text("$3.00 for 1 run")).toExist();
    row().loaded("usage", spent(0)).expect(button("By factory")).toBeAbsent();
  });

  it("waits in shape while what it has spent is read, and says why that could not be, with a way to try again", () => {
    row().expect(Locator.attr("aria-busy", "true")).toExist().expect(text("acme")).toExist().expect(text("Up to $2.00 a run")).toExist().expect(role("alert")).toBeAbsent();
    row().loadFailed("usage", new WorkbenchApiError({ status: 500, message: "The database is locked", path: "/" }))
      .expect(role("alert")).toHaveText("What it has spent could not be read. The database is lockedTry again").expect(Locator.attr("aria-busy", "true")).toBeAbsent()
      .click(button("Try again")).expectHas(refresh("workspaces"));
  });

  it("shows a name as it is written, whatever it holds", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    HtmlScene.start(WorkspaceRow, { workspaceId: hostile, summary: workspaceRow(hostile, { waitingForPerson: 1 }), budget: null, busy: false })
      .loaded("usage", usage(hostile, { byFactory: [{ factoryId: "<script>alert(2)</script>", spentUsd: 1, runs: 1, activeRuns: 0 }] }))
      .expect(role("heading", { name: hostile })).toExist().expect(Locator.tag("img")).toBeAbsent()
      .expect(link("1 waits for a review")).toHaveAttribute("href", "/annotate?workspace=%3Cimg+src%3Dx+onerror%3D%22alert%281%29%22%3E")
      .click(button("By factory")).expect(text("<script>alert(2)</script>")).toExist().expect(Locator.tag("script")).toBeAbsent();
  });
});
