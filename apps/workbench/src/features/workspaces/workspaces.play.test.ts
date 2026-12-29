/** The budget of a workspace as a person sets, changes and removes it, over a control plane that keeps what the page sends. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Schema, Struct } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import type { WorkspaceBudget } from "../../lib/types";
import { button, inWorkbench, link } from "../../testing";
import { budget, usage, workspaceRow } from "../../testing/fixtures";

const { text } = Locator;
const { label, role } = HtmlLocator;

const change = Schema.decodeSync(Schema.fromJsonString(cp.workspaceBudgets.changeWorkspaceBudget.input.mapFields(Struct.omit(["workspaceId"]))));

/** A control plane with one workspace, "acme", which has spent $12.40 this month. Gives what the page asked it to change, in order. */
const stubWorkspaces = () => {
  const asked: Array<string> = [];
  let kept: WorkspaceBudget | undefined;
  const spentUsd = 12.4;
  /** Null for what is not there, a string for what is refused. */
  const answer = (request: string, body: string): object | string | null => {
    switch (request) {
      case "GET /v1/workspaces":
        return { workspaces: [workspaceRow("acme", { runs: 12, waitingForPerson: 2 })], totalCount: 1, runsWithoutWorkspace: 0 };
      case "GET /v1/workspace-budgets":
        return { budgets: kept === undefined ? [] : [kept], totalCount: kept === undefined ? 0 : 1 };
      case "GET /v1/workspaces/acme/usage": {
        const cap = kept?.monthlyUsdCap ?? null;
        return usage("acme", { budget: kept ?? null, spentUsd, remainingUsd: cap === null ? null : Math.max(0, cap - spentUsd), exhausted: cap !== null && spentUsd >= cap, activeRuns: 0, runningRuns: 0 });
      }
      case "PATCH /v1/workspaces/acme/budget": {
        const limits = change(body);
        if (limits.perRunUsdCap === 13) return "13 is not a lucky cap";
        const before = kept ?? budget("acme", { monthlyUsdCap: null });
        // A limit that is left out stays, and null takes one off.
        const after = <Limit>(named: Limit | undefined, had: Limit) => (named === undefined ? had : named);
        kept = { ...before, monthlyUsdCap: after(limits.monthlyUsdCap, before.monthlyUsdCap), perRunUsdCap: after(limits.perRunUsdCap, before.perRunUsdCap), maxConcurrentRuns: after(limits.maxConcurrentRuns, before.maxConcurrentRuns) };
        return { workspaceId: "acme", budget: kept };
      }
      case "DELETE /v1/workspaces/acme/budget": {
        const removed = kept !== undefined;
        kept = undefined;
        return removed ? { ok: true } : null;
      }
      case "GET /v1/runs":
        return { runs: [], totalCount: 0, hasMore: false, nextCursor: null };
      case "GET /v1/factories":
        return { factories: [], rubrics: [] };
      case "GET /v1/approvals":
        return { approvals: [] };
      default:
        return { ok: true };
    }
  };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const request = `${init?.method ?? "GET"} ${new URL(url, "http://workbench").pathname}`;
    const body = typeof init?.body === "string" ? init.body : "";
    if (!request.startsWith("GET")) asked.push(`${request} ${body}`);
    const found = answer(request, body);
    return Promise.resolve(found === null ? Response.json({ error: "Not found" }, { status: 404 }) : typeof found === "string" ? Response.json({ error: found }, { status: 400 }) : Response.json(found));
  });
  return asked;
};

const inRow = (words: string) => Locator.inside(Locator.tag("li"), text(words));
const inMenu = (name: string) => role("menuitem", { name });
const monthly = label("Monthly cap, in dollars");
const perRun = label("Cap for one run, in dollars");

it("a workspace is given a budget, which its gauge then shows, the budget is changed until the month is spent, and removed", () => {
  const asked = stubWorkspaces();
  return inWorkbench("/workspaces", (play) =>
    Effect.gen(function* () {
      for (const said of ["acme", "No budget", "$12.40", "No monthly cap"]) yield* play.expect(inRow(said)).toExist();
      yield* play.expect(role("meter")).toBeAbsent();

      yield* play.click(button("Set a budget for acme"));
      yield* play.expect(role("dialog", { name: 'Set a budget for "acme"' })).toExist();
      yield* play.type(monthly, "50");
      yield* play.click(button("Set budget"));
      yield* play.expect(text('Saved the budget of "acme"')).toExist();
      yield* play.expect(role("dialog", { name: 'Set a budget for "acme"' })).toBeAbsent();
      for (const said of ["$12.40 of $50.00", "25%", "A new month begins on 1 January (UTC)"]) yield* play.expect(inRow(said)).toExist();
      yield* play.expect(role("meter", { name: "Monthly budget of acme" })).toHaveAttribute("aria-valuenow", "25");
      yield* play.expect(inRow("No budget")).toBeAbsent();

      // What the control plane refuses is said in the form, which stays as it was typed.
      yield* play.click(button("Actions for acme"));
      yield* play.click(inMenu("Change the budget"));
      yield* play.expect(monthly).toHaveValue("50");
      yield* play.type(perRun, "13");
      yield* play.click(button("Save"));
      yield* play.expect(role("alert")).toHaveText("It was not saved. 13 is not a lucky cap");
      yield* play.type(perRun, "2");
      yield* play.type(monthly, "10");
      yield* play.click(button("Save"));
      yield* play.expect(role("dialog", { name: 'Budget of "acme"' })).toBeAbsent();
      for (const said of ["Month spent", "Up to $2.00 a run", "$12.40 of $10.00", "refused with 402 (budget_exceeded)"]) yield* play.expect(inRow(said)).toExist();
      yield* play.expect(role("meter", { name: "Monthly budget of acme" })).toHaveAttributes({ "aria-valuenow": "100", "aria-valuetext": "124% of the monthly budget is spent" });

      // Its reviews are one press away, with only its own listed.
      yield* play.click(link("2 wait for a review"));
      yield* play.expect(role("combobox", { name: "Workspace" })).toHaveValue("acme");
      yield* Effect.flatMap(Router.Router, (router) => router.back);
      yield* play.expect(inRow("Month spent")).toExist();

      yield* play.click(button("Actions for acme"));
      yield* play.click(inMenu("Remove the budget"));
      yield* play.expect(role("alertdialog", { name: 'Remove the budget of "acme"?' })).toHaveText(/It is \$10\.00 a month, \$2\.00 a run now\./);
      yield* play.click(button("Remove budget"));
      yield* play.expect(text('"acme" has no budget any more')).toExist();
      yield* play.expect(inRow("No budget")).toExist();
      yield* play.expect(inRow("Month spent")).toBeAbsent();
      expect(asked).toEqual([
        'PATCH /v1/workspaces/acme/budget {"monthlyUsdCap":50}',
        'PATCH /v1/workspaces/acme/budget {"perRunUsdCap":13}',
        'PATCH /v1/workspaces/acme/budget {"monthlyUsdCap":10,"perRunUsdCap":2}',
        "DELETE /v1/workspaces/acme/budget ",
      ]);
    }),
  );
});

it("a budget is set for a workspace that has no run yet, and one that somebody else removed meanwhile is removed like any other", () => {
  const asked = stubWorkspaces();
  return inWorkbench("/workspaces", (play) =>
    Effect.gen(function* () {
      yield* play.click(button(/^Set a budget$/));
      yield* play.type(label("Workspace"), "acme");
      yield* play.type(label("Runs at once"), "3");
      yield* play.click(button("Set budget"));
      yield* play.expect(inRow("0 of 3 running")).toExist();

      yield* play.click(button("Actions for acme"));
      yield* play.click(inMenu("Remove the budget"));
      yield* Effect.promise(() => fetch("/v1/workspaces/acme/budget", { method: "DELETE" }));
      yield* play.click(button("Remove budget"));
      yield* play.expect(role("alertdialog")).toBeAbsent();
      yield* play.expect(inRow("No budget")).toExist();
      expect(asked).toEqual(['PATCH /v1/workspaces/acme/budget {"maxConcurrentRuns":3}', "DELETE /v1/workspaces/acme/budget ", "DELETE /v1/workspaces/acme/budget "]);
    }),
  );
});
