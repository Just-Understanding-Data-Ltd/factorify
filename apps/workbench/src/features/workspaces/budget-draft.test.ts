import { describe, expect, it } from "vitest";
import { budget } from "../../testing/fixtures";
import { budgetDraftOf, type BudgetDraft, newBudgetDraft, readBudgetDraft } from "./budget-draft";

const acme = budget("acme", { monthlyUsdCap: 50, perRunUsdCap: 2, maxConcurrentRuns: 3 });
const typed = (over: Partial<BudgetDraft>, from: BudgetDraft = budgetDraftOf(acme)): BudgetDraft => ({ ...from, ...over });
const read = (draft: BudgetDraft, saved: typeof acme | null = acme, taken: ReadonlyArray<string> = []) => readBudgetDraft(draft, saved, taken);

describe("the form of a budget", () => {
  it("is filled in with the limits that a workspace has, and is empty where it has none", () => {
    expect(budgetDraftOf(acme)).toEqual({ workspaceId: "acme", monthly: "50", perRun: "2", atOnce: "3" });
    expect(budgetDraftOf(budget("acme", { monthlyUsdCap: 0.5, perRunUsdCap: null, maxConcurrentRuns: null }))).toEqual({ workspaceId: "acme", monthly: "0.5", perRun: "", atOnce: "" });
    expect(newBudgetDraft("north")).toEqual({ workspaceId: "north", monthly: "", perRun: "", atOnce: "" });
  });

  it("sends the limits that were changed and no others, so that what somebody else set meanwhile stays", () => {
    expect(read(budgetDraftOf(acme))).toEqual({ wrong: {}, change: {} });
    expect(read(typed({ monthly: "80" }))).toEqual({ wrong: {}, change: { monthlyUsdCap: 80 } });
    expect(read(typed({ perRun: " $2.50 ", atOnce: "10" }))).toEqual({ wrong: {}, change: { perRunUsdCap: 2.5, maxConcurrentRuns: 10 } });
    expect(read(typed({ monthly: "1,250.75" }))).toEqual({ wrong: {}, change: { monthlyUsdCap: 1250.75 } });
    expect(read(typed({ monthly: ".5" }))).toEqual({ wrong: {}, change: { monthlyUsdCap: 0.5 } });
    // The same amount, written another way, is no change.
    expect(read(typed({ monthly: "50.00", perRun: "$2" }))).toEqual({ wrong: {}, change: {} });
  });

  it("takes a limit off when its field is emptied, and keeps 0 as a limit of nothing", () => {
    expect(read(typed({ perRun: "" }))).toEqual({ wrong: {}, change: { perRunUsdCap: null } });
    expect(read(typed({ monthly: "0" }))).toEqual({ wrong: {}, change: { monthlyUsdCap: 0 } });
    expect(read(typed({ monthly: "0.00", perRun: "0" }))).toEqual({ wrong: {}, change: { monthlyUsdCap: 0, perRunUsdCap: 0 } });
  });

  it("says at the field what cannot be a limit", () => {
    const wrong = (over: Partial<BudgetDraft>) => read(typed(over)).wrong;
    for (const monthly of ["-1", "ten", "1e3", "1.2.3", "$", "1,00", "0x10", "Infinity", "1 000", "５０"]) expect(wrong({ monthly }), monthly).toEqual({ monthly: "Give dollars as a number, such as 50 or 12.50" });
    expect(wrong({ monthly: "1000000001" })).toEqual({ monthly: "At most $1,000,000,000" });
    expect(wrong({ perRun: "0.000001" })).toEqual({ perRun: "An amount is counted to a thousandth of a cent, so it has at most 5 decimals" });
    for (const atOnce of ["1.5", "two", "-2", "1e2"]) expect(wrong({ atOnce }), atOnce).toEqual({ atOnce: "Give a whole number, such as 3" });
    expect(wrong({ atOnce: "0" })).toEqual({ atOnce: "At least 1. Leave it empty for no limit" });
    expect(wrong({ atOnce: "10001" })).toEqual({ atOnce: "At most 10,000" });
    // Nothing is sent while something is wrong.
    expect(read(typed({ monthly: "80", atOnce: "0" })).change).toBeUndefined();
  });

  it("is not sent without a limit, and says what to do instead", () => {
    expect(read(typed({ monthly: "", perRun: "", atOnce: "" }))).toEqual({ wrong: {}, lacks: "A budget has at least one limit. To have none, remove the budget instead." });
    expect(read(newBudgetDraft("north"), null)).toEqual({ wrong: {}, lacks: "Give at least one limit" });
    expect(read({ ...newBudgetDraft("north"), monthly: "0" }, null)).toEqual({ wrong: {}, workspaceId: "north", change: { monthlyUsdCap: 0 } });
  });

  it("names the workspace of a new one, which has to be a name that a run can carry and has no budget yet", () => {
    const fresh = (workspaceId: string) => read({ ...newBudgetDraft(workspaceId), monthly: "5" }, null, ["acme"]);
    expect(fresh("")).toEqual({ wrong: {}, lacks: "Name the workspace" });
    expect(fresh("  ")).toEqual({ wrong: {}, lacks: "Name the workspace" });
    expect(fresh("two words").wrong).toEqual({ workspaceId: "A workspace id has 1 to 128 letters, digits and . _ - : @" });
    expect(fresh("<script>").wrong).toEqual({ workspaceId: "A workspace id has 1 to 128 letters, digits and . _ - : @" });
    expect(fresh("a".repeat(129)).wrong).toEqual({ workspaceId: "A workspace id has 1 to 128 letters, digits and . _ - : @" });
    expect(fresh("acme").wrong).toEqual({ workspaceId: "It has a budget already. Change that one in the list" });
    expect(fresh(" team:north@eu ")).toEqual({ wrong: {}, workspaceId: "team:north@eu", change: { monthlyUsdCap: 5 } });
  });
});
