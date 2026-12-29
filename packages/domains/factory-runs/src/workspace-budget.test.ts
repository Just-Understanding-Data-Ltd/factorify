import { describe, expect, it } from "@effect/vitest";
import { putWorkspaceBudget, type WorkspaceBudgetInput } from "@domains/spend";
import { spendEntries } from "@domains/spend/schema";
import { createSpendEntriesFactory } from "@domains/spend/testing";
import { insertRuns, openDurableWorkflowDb, type RunRow } from "./testing";
import { heldWorkspaces, runBudget, workspaceStartRefusal, workspaceUsage } from "./workspace-budget";

const JUNE = "2026-06-15T12:00:00.000Z";

/** A database in which workspace `north` has this budget and these runs. */
const setup = (budget: WorkspaceBudgetInput | undefined, ...runs: ReadonlyArray<RunRow>) => {
  const { db } = openDurableWorkflowDb();
  if (budget !== undefined) putWorkspaceBudget(db, "north", budget, "2026-01-01T00:00:00.000Z");
  const rows = runs.map((run) => ({ workspace_id: "north", status: "passed", ...run }));
  insertRuns(db, ...rows);
  let entries = 0;
  /** A run was billed this much, at this instant, for the workspace that the run is of, as the ledger writes it. */
  const paid = (runId: string, millicents: number, at = JUNE, costKind = "billed") => {
    entries += 1;
    const workspaceId = rows.find(({ id }) => id === runId)?.workspace_id ?? null;
    db.insert(spendEntries)
      .values(createSpendEntriesFactory({ id: `spd_${entries}`, run_id: runId, workspace_id: workspaceId, factory_id: "f1", cost_kind: costKind, millicents, created_at: at }))
      .run();
  };
  return { db, paid };
};

describe("starting a run for a workspace", () => {
  // @spec INV-DISPATCH-120
  it("is refused once the cap of the month is spent, with what was spent and when the month ends", () => {
    const { db, paid } = setup({ monthlyUsdCap: 1 }, { id: "r1" }, { id: "r2" });
    paid("r1", 60_000);
    expect(workspaceStartRefusal(db, "north", JUNE)).toBeUndefined();
    paid("r2", 40_000);
    const refusal = workspaceStartRefusal(db, "north", JUNE);
    expect(refusal).toMatchObject({
      code: "budget_exceeded",
      message: 'Workspace "north" has spent $1.00 of its monthly budget of $1.00. Nothing more is started for it until the budget is raised or the next month (UTC) begins',
      details: { workspaceId: "north", cap: "monthly", capUsd: 1, spentUsd: 1, remainingUsd: 0, periodStart: "2026-06-01T00:00:00.000Z", periodEnd: "2026-07-01T00:00:00.000Z" },
    });
  });

  // @spec INV-DISPATCH-120
  it("is as before for a run of no workspace, a workspace without a budget, and a budget without a cap of the month", () => {
    const none = setup(undefined, { id: "r1" });
    none.paid("r1", 9_000_000);
    expect(workspaceStartRefusal(none.db, "north", JUNE)).toBeUndefined();
    expect(workspaceStartRefusal(none.db, null, JUNE)).toBeUndefined();
    expect(workspaceStartRefusal(none.db, undefined, JUNE)).toBeUndefined();

    const other = setup({ perRunUsdCap: 0.01, maxConcurrentRuns: 1 }, { id: "r1" });
    other.paid("r1", 9_000_000);
    expect(workspaceStartRefusal(other.db, "north", JUNE)).toBeUndefined();
    // Another workspace's budget is no business of this one.
    expect(workspaceStartRefusal(other.db, "south", JUNE)).toBeUndefined();
  });

  // @spec INV-DISPATCH-120
  it("counts the calendar month of UTC: what was paid before its first instant or from its last on is of another month", () => {
    const { db, paid } = setup({ monthlyUsdCap: 1 }, { id: "r1" });
    paid("r1", 100_000, "2026-05-31T23:59:59.999Z");
    paid("r1", 100_000, "2026-07-01T00:00:00.000Z");
    expect(workspaceStartRefusal(db, "north", JUNE)).toBeUndefined();
    expect(workspaceStartRefusal(db, "north", "2026-05-31T23:59:59.999Z")).toMatchObject({ details: { periodStart: "2026-05-01T00:00:00.000Z", spentUsd: 1 } });
    paid("r1", 100_000, "2026-06-01T00:00:00.000Z");
    expect(workspaceStartRefusal(db, "north", "2026-06-30T23:59:59.999Z")).toMatchObject({ code: "budget_exceeded" });
    // The next month begins with nothing spent.
    expect(workspaceStartRefusal(db, "north", "2026-08-01T00:00:00.000Z")).toBeUndefined();
  });

  // @spec INV-DISPATCH-120
  it("counts each run once: what a child was paid is the child's, and only what is billed counts", () => {
    const { db, paid } = setup(
      { monthlyUsdCap: 1 },
      { id: "parent", root_run_id: "parent" },
      { id: "child", parent_run_id: "parent", root_run_id: "parent" },
      { id: "elsewhere", workspace_id: "south" },
      { id: "nobody", workspace_id: null },
    );
    paid("parent", 30_000);
    paid("child", 30_000);
    // Of another workspace, of none, and what a subscription would have cost: none of it is this workspace's money.
    paid("elsewhere", 500_000);
    paid("nobody", 500_000);
    paid("child", 500_000, JUNE, "subscription-equivalent");
    expect(workspaceUsage(db, "north", JUNE).spentUsd).toBe(0.6);
    expect(workspaceStartRefusal(db, "north", JUNE)).toBeUndefined();
    paid("child", 40_000);
    expect(workspaceStartRefusal(db, "north", JUNE)).toMatchObject({ details: { spentUsd: 1 } });
  });

  it("lets nothing start under a cap of nothing", () => {
    const { db } = setup({ monthlyUsdCap: 0 });
    expect(workspaceStartRefusal(db, "north", JUNE)).toMatchObject({ code: "budget_exceeded", details: { capUsd: 0, spentUsd: 0, remainingUsd: 0 } });
  });
});

describe("what its workspace's budget leaves a run", () => {
  /** A run of north below the run "top", unless `more` says otherwise. */
  const run = (id: string, cost: number, more: RunRow = {}) => ({
    ...more,
    id,
    cost_millicents: cost,
    status: more.status ?? "running",
    root_run_id: more.root_run_id === undefined ? "top" : more.root_run_id,
    workspace_id: more.workspace_id === undefined ? "north" : more.workspace_id,
  });

  // @spec INV-DISPATCH-122
  it("is nothing to hold to without a workspace or a budget", () => {
    const { db } = setup(undefined, run("top", 900_000));
    expect(runBudget(db, run("top", 900_000), JUNE)).toEqual({ limits: [], spent: undefined });
    const capped = setup({ perRunUsdCap: 1 });
    expect(runBudget(capped.db, { id: "r", root_run_id: null, workspace_id: null, cost_millicents: 900_000 }, JUNE)).toEqual({ limits: [], spent: undefined });
  });

  // @spec INV-DISPATCH-122
  it("is the rest of the cap of a run, which the run shares with the runs that it started in the same workspace", () => {
    const rows = [run("top", 30_000), run("kid", 20_000, { parent_run_id: "top" }), run("grandkid", 10_000, { parent_run_id: "kid" })];
    // One that the run started for another workspace is paid from that one's budget.
    const { db } = setup({ perRunUsdCap: 1 }, ...rows, run("lent", 70_000, { parent_run_id: "top", workspace_id: "south" }), run("alone", 80_000, { root_run_id: "alone" }));
    // 60 of 100 are gone in the tree, and its three runs may all spend at this moment: each may add a third of the 40
    // that are left to what it has cost itself, so that together they stop at the cap.
    expect(runBudget(db, rows[0] ?? run("top", 0), JUNE)).toEqual({ limits: [{ cap: "workspace-run", millicents: 43_333 }], spent: undefined });
    expect(runBudget(db, rows[2] ?? run("top", 0), JUNE)).toEqual({ limits: [{ cap: "workspace-run", millicents: 23_333 }], spent: undefined });
    expect(runBudget(db, run("alone", 80_000, { root_run_id: "alone" }), JUNE).limits).toEqual([{ cap: "workspace-run", millicents: 100_000 }]);
  });

  // @spec INV-DISPATCH-122
  it("leaves the whole rest of the cap of a run to the one run of its tree that may spend", () => {
    // The parent waits for its children, one of which has ended: only the other spends.
    const rows = [run("top", 30_000, { status: "waiting-children" }), run("kid", 20_000, { parent_run_id: "top" }), run("done", 10_000, { parent_run_id: "top", status: "passed" })];
    const { db } = setup({ perRunUsdCap: 1 }, ...rows);
    expect(runBudget(db, rows[1] ?? run("top", 0), JUNE).limits).toEqual([{ cap: "workspace-run", millicents: 60_000 }]);
    // A run that asks while it is not counted itself, such as one that just woke, is not left more than there is.
    expect(runBudget(db, rows[0] ?? run("top", 0), JUNE).limits).toEqual([{ cap: "workspace-run", millicents: 70_000 }]);
  });

  // @spec INV-DISPATCH-122
  it("never lets the runs of a tree that spend at once pass the cap of a run together", () => {
    const kids = Array.from({ length: 7 }, (_unused, index) => run(`kid-${index}`, 0, { parent_run_id: "top" }));
    const { db } = setup({ perRunUsdCap: 1 }, run("top", 10_000, { status: "waiting-children" }), ...kids);
    const most = kids.map((kid) => runBudget(db, kid, JUNE).limits[0]?.millicents ?? Number.POSITIVE_INFINITY);
    expect(most).toEqual(kids.map(() => 12_857));
    expect(10_000 + most.reduce((total, each) => total + each, 0)).toBeLessThanOrEqual(100_000);
  });

  // @spec INV-DISPATCH-122
  it("names the cap that is used up, the run's own first, and leaves the run nothing more", () => {
    const { db, paid } = setup({ perRunUsdCap: 0.5, monthlyUsdCap: 1 }, run("top", 30_000), run("kid", 20_000, { parent_run_id: "top" }), { id: "old" });
    paid("top", 30_000);
    paid("kid", 20_000);
    expect(runBudget(db, run("kid", 20_000), JUNE)).toEqual({
      limits: [
        { cap: "workspace-run", millicents: 20_000 },
        { cap: "workspace-month", millicents: 70_000 },
      ],
      spent: { cap: "per-run", capMillicents: 50_000, spentMillicents: 50_000 },
    });
    paid("old", 60_000);
    expect(runBudget(db, run("solo", 0, { root_run_id: "solo" }), JUNE)).toEqual({
      limits: [
        { cap: "workspace-run", millicents: 50_000 },
        { cap: "workspace-month", millicents: 0 },
      ],
      spent: { cap: "monthly", capMillicents: 100_000, spentMillicents: 110_000 },
    });
  });
});

describe("the workspaces whose queued runs wait", () => {
  const queued = { id: "q1", status: "queued" };

  // @spec INV-DISPATCH-121
  it("are those that have as many runs running as they may", () => {
    const { db } = setup({ maxConcurrentRuns: 2 }, queued, { id: "a", status: "running" }, { id: "b", status: "waiting-human-review" }, { id: "c", status: "sleeping" });
    expect(heldWorkspaces(db, JUNE)).toEqual(new Map());
    insertRuns(db, { id: "d", status: "running", workspace_id: "north" }, { id: "e", status: "running", workspace_id: "south" });
    expect(heldWorkspaces(db, JUNE)).toEqual(new Map([["north", { reason: "concurrency", running: 2, atMost: 2, limits: { perRunCapMillicents: null, monthlyCapMillicents: null, maxConcurrentRuns: 2 } }]]));
  });

  // @spec INV-DISPATCH-121
  it("are those whose month is spent, with what their running runs may still spend under the cap of a run", () => {
    const { db, paid } = setup({ monthlyUsdCap: 1, perRunUsdCap: 0.4 }, queued, { id: "a", status: "running", cost_millicents: 10_000 }, { id: "done" });
    paid("a", 10_000);
    paid("done", 20_000);
    // 30 are spent, and the running run may spend 30 more: 40 are left for another.
    expect(heldWorkspaces(db, JUNE)).toEqual(new Map());
    paid("done", 39_999);
    expect(heldWorkspaces(db, JUNE)).toEqual(new Map());
    paid("done", 1);
    const limits = { perRunCapMillicents: 40_000, monthlyCapMillicents: 100_000, maxConcurrentRuns: null };
    // 70 are paid, and the 30 that the running run may still spend are all that is left.
    expect(heldWorkspaces(db, JUNE)).toEqual(new Map([["north", { reason: "monthly_cap", spentMillicents: 70_000, reservedMillicents: 30_000, capMillicents: 100_000, limits }]]));
    // What last month cost holds nothing back.
    expect(heldWorkspaces(db, "2026-07-01T00:00:00.000Z")).toEqual(new Map());
  });

  // @spec INV-DISPATCH-121
  it("are held by what they spent and have running themselves, never by another workspace's", () => {
    const { db, paid } = setup(
      { monthlyUsdCap: 1, perRunUsdCap: 0.5, maxConcurrentRuns: 2 },
      queued,
      { id: "mine", status: "running", cost_millicents: 10_000 },
      { id: "q-south", status: "queued", workspace_id: "south" },
      { id: "theirs-1", status: "running", workspace_id: "south", cost_millicents: 90_000 },
      { id: "theirs-2", status: "running", workspace_id: "south" },
      { id: "theirs-3", status: "running", workspace_id: "south" },
      { id: "q-none", status: "queued", workspace_id: null },
      { id: "nobody", status: "running", workspace_id: null },
    );
    putWorkspaceBudget(db, "south", { monthlyUsdCap: 50 }, "2026-01-01T00:00:00.000Z");
    paid("mine", 10_000);
    paid("theirs-1", 900_000);
    paid("nobody", 900_000);
    // North has paid 10 and may spend 40 more in its one running run. South has three running and has paid far more
    // than north may, and a run of no workspace as much: none of it is north's, and south is far from its own cap.
    expect(heldWorkspaces(db, JUNE)).toEqual(new Map());
    expect(heldWorkspaces(db, JUNE, "north")).toEqual(new Map());
    paid("mine", 50_000);
    expect(heldWorkspaces(db, JUNE)).toEqual(
      new Map([
        ["north", { reason: "monthly_cap", spentMillicents: 60_000, reservedMillicents: 40_000, capMillicents: 100_000, limits: { perRunCapMillicents: 50_000, monthlyCapMillicents: 100_000, maxConcurrentRuns: 2 } }],
      ]),
    );
  });

  // @spec INV-DISPATCH-121
  it("are none without a budget, and only those that have a queued run unless one is asked for", () => {
    expect(heldWorkspaces(setup(undefined, queued, { id: "a", status: "running" }).db, JUNE)).toEqual(new Map());
    const { db } = setup({ monthlyUsdCap: 0 }, { id: "a", status: "running" });
    expect(heldWorkspaces(db, JUNE)).toEqual(new Map());
    expect(heldWorkspaces(db, JUNE, "north")).toEqual(
      new Map([["north", { reason: "monthly_cap", spentMillicents: 0, reservedMillicents: 0, capMillicents: 0, limits: { perRunCapMillicents: null, monthlyCapMillicents: 0, maxConcurrentRuns: null } }]]),
    );
    expect(heldWorkspaces(db, JUNE, "south")).toEqual(new Map());
  });
});

describe("what a workspace has used", () => {
  it("is what was paid this month, what is left, its open runs, and the same for each factory, the dearest first", () => {
    const { db, paid } = setup(
      { monthlyUsdCap: 2, maxConcurrentRuns: 4 },
      { id: "a", factory_id: "films", status: "running" },
      { id: "b", factory_id: "films", status: "passed" },
      { id: "c", factory_id: "news", status: "queued" },
      { id: "d", factory_id: "news", status: "waiting-human-review" },
      { id: "e", factory_id: "idle", status: "failed" },
      { id: "z", factory_id: "films", status: "running", workspace_id: "south" },
    );
    paid("a", 50_000);
    paid("b", 25_000);
    paid("b", 5_000, "2026-05-20T00:00:00.000Z");
    paid("d", 100_000);
    paid("z", 900_000);
    expect(workspaceUsage(db, "north", JUNE)).toEqual({
      workspaceId: "north",
      period: { start: "2026-06-01T00:00:00.000Z", end: "2026-07-01T00:00:00.000Z" },
      spentUsd: 1.75,
      budget: { workspaceId: "north", perRunUsdCap: null, monthlyUsdCap: 2, maxConcurrentRuns: 4, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      remainingUsd: 0.25,
      exhausted: false,
      activeRuns: 3,
      runningRuns: 1,
      byFactory: [
        { factoryId: "news", spentUsd: 1, runs: 1, activeRuns: 2 },
        { factoryId: "films", spentUsd: 0.75, runs: 2, activeRuns: 1 },
      ],
    });
  });

  it("is nothing for a workspace that nobody has heard of, and never less than nothing left", () => {
    const { db, paid } = setup({ monthlyUsdCap: 1 }, { id: "a" });
    expect(workspaceUsage(db, "south", JUNE)).toMatchObject({ spentUsd: 0, budget: null, remainingUsd: null, exhausted: false, activeRuns: 0, runningRuns: 0, byFactory: [] });
    paid("a", 130_000);
    expect(workspaceUsage(db, "north", JUNE)).toMatchObject({ spentUsd: 1.3, remainingUsd: 0, exhausted: true });
  });
});
