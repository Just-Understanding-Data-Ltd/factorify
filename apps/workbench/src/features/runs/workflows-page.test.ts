import type { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Scene } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { refresh } from "../../lib/queries";
import { navigatePush, navigateReplace, openRun, reviewRun, WorkbenchRoute } from "../../lib/routes";
import type { RunRow, RunsPageData } from "../../lib/types";
import { button, choice, click, link, row } from "../../testing";
import { armRow, banditsData, busy, factories, factoryRow, runRow, runsPage, workspaceRow } from "../../testing/fixtures";
import { StartRun, StartRunEvents } from "./start-run";
import { WorkflowsPage } from "./workflows-page";

const { placeholder, role } = HtmlLocator;
const { inside, text } = Locator;
const { Workflows } = WorkbenchRoute;

const CLOCK = "workbench/WorkflowsClock";
/** What the clock says so many seconds after the page was opened, at eight. */
const after = (seconds: number) => ({ _tag: "Ticked" as const, now: Date.parse("2026-12-21T08:00:00Z") + seconds * 1000 });

const listing = (...runs: ReadonlyArray<RunRow>): RunsPageData => ({ runs, nextCursor: null, hasMore: false, totalCount: runs.length });
const arms = banditsData([armRow({ id: "arm_dry", slug: "dry-humour" })]);
const workspaces = [workspaceRow("north"), workspaceRow("south")];

const open = (props: Component.Props<typeof WorkflowsPage> = {}, page: RunsPageData = runsPage) =>
  HtmlScene.start(WorkflowsPage, props).loaded("factories", factories).loaded("workspaces", workspaces).loaded("arms", arms).loaded("runs", page).subscription(CLOCK, after(0));

const running = runRow({
  id: "run_1", title: "Tides", status: "running", current_stage: "voice", arm_id: "arm_dry", cost_millicents: 42_000,
  step_count: 3, usual_step_count: 7, started_at: "2026-12-21T07:48:00Z", worked_ms: 60_000, working_since: "2026-12-21T07:50:00Z",
});
const waiting = runRow({
  id: "run_2", title: "Moons", factory_id: "clips", status: "waiting-human-review", current_stage: "approve", step_count: 4, usual_step_count: 7,
  created_at: "2026-12-21T01:00:00Z", started_at: "2026-12-21T05:00:00Z", worked_ms: 480_000,
});

describe("a run in the list", () => {
  it("says what it makes and for whom, how it stands and where, when it began, how long it was worked on and what it cost", () => {
    open({}, listing(running))
      .expect(row("Tides")).toHaveText(/Articles.*dry-humour.*running.*Step 3 of 7: voice.*12 minutes ago.*11m 0s so far.*\$0\.42/)
      .expect(inside(row("Tides"), Locator.attr("datetime", "2026-12-21T07:48:00Z"))).toHaveAttribute("title", /Dec.*21/);
  });

  it("says which workspace it belongs to, beside its factory, and nothing of it when it belongs to none", () => {
    const badge = Locator.attr("title", "The workspace it belongs to");
    open({}, listing(runRow({ title: "Tides", workspace_id: "north" }), runRow({ id: "run_2", title: "Moons" }), runRow({ id: "run_3", title: "Stars", workspace_id: null })))
      .expect(inside(row("Tides"), badge)).toHaveText("Workspace north")
      .expect(row("Tides")).toHaveText(/Articles\s*Workspace north/)
      .expect(badge).toHaveCount(1);
  });

  it("says nothing of time or money before it has begun, only since when it is queued", () => {
    open({}, listing(runRow({ title: "Stars", status: "queued", attempts: 0, created_at: "2026-12-21T07:55:00Z" })))
      .expect(row("Stars")).toHaveText(/queued\s*Queued 5 minutes ago$/);
  });

  it("leaves out the default arm, and the step of a run that passed", () => {
    open({}, listing(runRow({ title: "Rocks", current_stage: "publish", step_count: 7, usual_step_count: 7, started_at: "2026-12-19T06:00:00Z", worked_ms: 90_000 })))
      .expect(row("Rocks")).toHaveText(/Articles\s*passed\s*2 days ago\s*1m 30s$/);
  });

  it("stands still while it waits for a person, and leads to its review", () => {
    open({}, listing(waiting))
      .expect(row("Moons")).toHaveText(/Clips\s*waiting for review\s*Review it\s*3 hours ago\s*8m 0s$/)
      .expect(link("Review it")).toHaveAttribute("href", "/annotate/run_2")
      .click(link("Review it")).expectExact(reviewRun("run_2"));
  });

  it("is a link, which the browser can open elsewhere, and opens from anywhere in its row", () => {
    open({}, listing(running)).expect(link("Tides")).toHaveAttribute("href", "/workflows/run_1").click(link("Tides")).expectExact(openRun("run_1"));
    open({}, listing(running)).click(row("Tides")).expectExact(openRun("run_1"));
    open({}, listing(running)).fire(link("Tides"), "click", click({ meta: true })).expectIgnored();
    open({}, listing(waiting)).fire(link("Review it"), "click", click({ ctrl: true })).expectIgnored();
  });

  it("says which run made it, and how many it made itself", () => {
    const parent = runRow({ id: "run_9", title: "Tides", child_count: 2 });
    const child = runRow({ id: "run_10", title: "A clip of water", parent_run_id: "run_9", depth: 1 });
    const orphan = runRow({ id: "run_11", title: "A clip of moons", parent_run_id: "run_4", depth: 1 });
    open({}, listing(parent, child, orphan))
      .expect(row("Made 2 other runs")).toHaveText(/^Tides/)
      .expect(row("A clip of water")).toHaveText(/Made by Tides/)
      .expect(row("A clip of moons")).toHaveText(/Made by another run/)
      .click(link("another run")).expectExact(openRun("run_4"));
  });

  it("is reached from the one before with the arrow keys", () => {
    open({}, listing(running, waiting)).keydown(link("Tides"), "ArrowDown").expectHas(HtmlCommand.Focus);
    open({}, listing(running, waiting)).keydown(link("Moons"), "ArrowUp").expectHas(HtmlCommand.Focus);
    open({}, listing(running, waiting)).keydown(link("Tides"), "ArrowUp").expectIgnored();
    open({}, listing(running, waiting)).keydown(link("Moons"), "ArrowDown").expectIgnored();
  });
});

describe("the filters", () => {
  const filters = { factory: "articles", workspace: "north", status: "failed", q: "tide", rootsOnly: "true" };
  const workspace = Locator.attr("aria-label", "Workspace");
  const ordered = { ...filters, sort: "run", dir: "asc" };
  const later = { ...ordered, cursor: "c1" };
  const goesTo = (search: Component.Props<typeof WorkflowsPage>) => navigatePush(Workflows({ search }));

  it("keep each other and the order when one changes, and start again at the first page", () => {
    open(later).change(choice("clips"), "clips").expectHas(goesTo({ ...ordered, factory: "clips" }));
    open(later).change(choice("passed"), "passed").expectHas(goesTo({ ...ordered, status: "passed" }));
    open(later).change(workspace, "south").expectHas(goesTo({ ...ordered, workspace: "south" }));
    const { workspace: _north, ...everywhere } = ordered;
    open(later).change(workspace, "").expectHas(goesTo(everywhere));
    open(later).click(button(/^Waiting for you/)).expectHas(goesTo({ ...ordered, status: "waiting-human-review" }));
    open(later).type(placeholder("Search by title, step or id"), " moon ").expectHas(navigateReplace(Workflows({ search: { ...ordered, q: " moon " } })));
    const { rootsOnly: _, ...withChildren } = ordered;
    open(later).click(role("switch")).expectHas(goesTo(withChildren));
    open(withChildren).click(role("switch")).expectHas(goesTo(ordered));
  });

  it("ask for the runs of the workspace that is chosen, of those that runs belong to", () => {
    const asked = (props: Component.Props<typeof WorkflowsPage>) => open(props).queryInfo.find(({ name }) => name === "runs")?.args;
    expect(asked({ workspace: "north", factory: "articles" })).toMatchObject({ workspaceId: "north", factoryId: "articles" });
    expect(asked({})).toMatchObject({ workspaceId: undefined });
    open({ workspace: "north" })
      .expect(workspace).toHaveValue("north")
      .expect(inside(workspace, Locator.tag("option"))).toHaveCount(3)
      .expect(inside(workspace, Locator.attr("value", ""))).toHaveText("All workspaces");
    // Where no run belongs to one, there is nothing to choose.
    open().loaded("workspaces", []).expect(workspace).toBeAbsent();
    open({}, listing()).loaded("workspaces", []).expect(text("No runs yet")).toExist();
    open({ workspace: "north" }, listing()).expect(text("No run matches these filters")).toExist();
  });

  it("show how many runs stand how, one click away, and which one is on", () => {
    open({ status: "failed" }, { ...runsPage, statusCounts: { failed: 3, "waiting-human-review": 2, passed: 35 } })
      .expect(button("All 40")).toHaveAttribute("aria-pressed", "false")
      .expect(button("Running 0")).toExist()
      .expect(button("Waiting for you 2")).toExist()
      .expect(button("Failed 3")).toHaveAttribute("aria-pressed", "true")
      .click(button("All 40")).expectHas(goesTo({}));
    // An older control plane counts none.
    open().expect(button("All")).toHaveAttribute("aria-pressed", "true");
  });

  it("name every other status in words", () => {
    open({ status: "timed_out" })
      .expect(choice("passed")).toHaveValue("timed_out")
      .expect(inside(choice("passed"), Locator.attr("value", "timed_out"))).toHaveText("Timed out")
      .expect(inside(choice("passed"), Locator.attr("value", "failed"))).toBeAbsent();
  });

  it("can all be taken off at once when they find nothing", () => {
    open(filters, listing()).expect(text("No run matches these filters")).toExist().click(button("Clear filters")).expectHas(goesTo({}));
  });

  it("are not to blame when there are no runs, and the list says how to get one", () => {
    open({}, listing())
      .expect(text("No runs yet")).toExist()
      .expect(button("Clear filters")).toBeAbsent()
      .expect(link("Set up a schedule")).toHaveAttribute("href", "/schedules");
  });
});

describe("starting a run", () => {
  const ready = [factoryRow("articles", { name: "Articles", workflow_name: "article", workflow_version: 1 })];
  const start = button("Start a run");
  const openWith = (page: RunsPageData, props: Component.Props<typeof WorkflowsPage> = {}) =>
    HtmlScene.start(WorkflowsPage, props).loaded("factories", ready).loaded("workspaces", workspaces).loaded("arms", arms).loaded("runs", page).subscription(CLOCK, after(0));
  const forms = (scene: ReturnType<typeof openWith>) => Scene.children(scene.view, StartRun).map(({ props }) => props);

  it("opens a form for the factory in view, or else that of the newest run, until that is left", () => {
    expect(forms(openWith(listing(waiting, running), { factory: "articles" }).click(start))).toEqual([{ factoryId: "articles" }]);
    const opened = openWith(listing(waiting, running)).click(start);
    expect(forms(opened)).toEqual([{ factoryId: "clips" }]);
    expect(forms(opened.childEmit(StartRun, StartRunEvents.Closed()).expectNone())).toEqual([]);
  });

  it("starts it in the workspace whose runs are in view", () => {
    expect(forms(openWith(listing(waiting, running), { factory: "articles", workspace: "north" }).click(start))).toEqual([{ factoryId: "articles", workspaceId: "north" }]);
  });

  it("is offered once there is a factory to start one of, on an empty list too", () => {
    openWith(listing()).expect(start).toHaveCount(2).expect(link("Set up a schedule")).toExist();
    open({}, listing()).expect(start).toBeAbsent().expect(link("Set up a schedule")).toExist();
  });
});

it("goes on by cursor and back the way it came, also after the browser went back, and orders by a column", () => {
  const filters = { factory: "articles", sort: "run", dir: "asc" };
  const later = { ...filters, cursor: "c1" };
  const next = { ...filters, cursor: "after-run_2" };
  const turned = (from: typeof later | typeof filters) =>
    open(from).click(button("Next")).keepPending(navigatePush(Workflows({ search: next }))).props(next).loaded("runs", runsPage);
  turned(later).click(button("Previous")).expectHas(navigatePush(Workflows({ search: later })));
  turned(filters).props(filters).loaded("runs", runsPage).expect(button("Previous")).toBeDisabled();
  open(later).click(button("First page")).expectHas(navigatePush(Workflows({ search: filters })));
  open({ factory: "articles" }).click(button("Started")).expectHas(navigateReplace(Workflows({ search: { factory: "articles", sort: "started", dir: "asc" } })));
});

describe("a list that is live", () => {
  const older = runRow({ id: "run_1", title: "Tides", status: "running", created_at: "2026-12-21T07:00:00Z" });
  const newer = runRow({ id: "run_2", title: "Moons", status: "queued", attempts: 0, created_at: "2026-12-21T07:59:00Z" });
  const rows = role("region", { name: "Runs" });
  type Scene = ReturnType<typeof open>;
  const pointAt = (scene: Scene) => scene.fire(rows, "pointermove", click());
  const pointElsewhere = (scene: Scene) => scene.fire(rows, "pointerleave", click());
  const tick = (seconds: number) => (scene: Scene) => scene.subscription(CLOCK, after(seconds)).keepPending(refresh("workflows"));

  it("reads the runs again every few seconds, and not while a read is under way", () => {
    open().expectNone().subscription(CLOCK, after(5)).expectExact(refresh("workflows"));
    open().loaded("runs", runsPage, { waiting: true }).subscription(CLOCK, after(5)).expectNone();
  });

  it("shows a new run at once while nobody is at work in it", () => {
    open({}, listing(older)).loaded("runs", listing(newer, older)).expect(row("Moons")).toExist().expect(button(/^Show/)).toBeAbsent();
  });

  it("keeps its rows in place under the pointer, says what is new of them, and shows the others once it has left", () => {
    const held = open({}, listing(older)).pipe(pointAt).loaded("runs", listing(newer, { ...older, status: "passed" }));
    held.expect(row("Moons")).toBeAbsent().expect(row("Tides")).toHaveText(/passed/).expect(button("Show 1 new run")).toExist();
    held.pipe(pointElsewhere).expect(row("Moons")).toExist().expect(button(/^Show/)).toBeAbsent();
  });

  it("keeps them in order too, whatever that is", () => {
    const [ends, stays] = [runRow({ id: "run_a", title: "Tides", status: "running" }), runRow({ id: "run_b", title: "Moons", status: "sleeping" })];
    const first = Locator.make("the first run", (root) => Locator.all(root, Locator.tag("tr")).slice(1, 2));
    const held = open({ sort: "status", dir: "asc" }, listing(ends, stays)).pipe(pointAt).loaded("runs", listing({ ...ends, status: "timed_out" }, { ...stays, status: "failed" }));
    held.expect(first).toHaveText(/^Tides.*timed out/);
    held.pipe(pointElsewhere).expect(first).toHaveText(/^Moons.*failed/);
  });

  it("shows the others when asked, and goes to the first", () => {
    open({}, listing(older)).pipe(pointAt).loaded("runs", listing(newer, older)).click(button("Show 1 new run")).expectHas(HtmlCommand.Focus).expect(row("Moons")).toExist();
  });

  it("goes on by itself once the pointer has rested for a while", () => {
    const rests = open({}, listing(older)).pipe(pointAt).loaded("runs", listing(newer, older)).pipe(tick(10));
    rests.expect(row("Moons")).toBeAbsent().pipe(tick(20)).expect(row("Moons")).toExist();
  });

  it("stays as it is for as long as the page is scrolled down", () => {
    const scrolled = open({}, listing(older)).fireWindow("scroll", { top: 400 }).loaded("runs", listing(newer, older)).pipe(tick(600));
    scrolled.expect(row("Moons")).toBeAbsent().fireWindow("scroll", { top: 0 }).expect(row("Moons")).toExist();
  });

  it("never keeps the rows of the filters before", () => {
    const filtered = open({}, listing(older)).pipe(pointAt).props({ status: "queued" }).loaded("runs", listing(older), { waiting: true }).pipe(pointAt);
    filtered.loaded("runs", listing(newer)).expect(row("Tides")).toBeAbsent().expect(row("Moons")).toExist();
  });

  it("keeps the last rows when they can't be read again, and says from when they are", () => {
    const failed = open({}, listing(older)).loadFailed("runs", busy);
    failed.expect(row("Tides")).toExist().expect(role("status")).toHaveText(/Not up to date/).click(button("Try again")).expectExact(refresh("workflows"));
    const never = HtmlScene.start(WorkflowsPage, {}).loaded("factories", factories).loaded("workspaces", workspaces).loaded("arms", arms).loadFailed("runs", busy);
    never.expect(text("The runs can't be read")).toExist().click(button("Try again")).expectHas(refresh("workflows"));
  });
});
