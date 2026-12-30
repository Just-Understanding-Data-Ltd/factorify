import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { DateRangePicker, DateRangePickerEvents } from "../../components/shared/date-range-picker";
import { LineChart } from "../../components/shared/line-chart";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { readDateRange, usualRange } from "../../lib/date-range";
import { factoryPage, navigatePush, openRun, WorkbenchRoute } from "../../lib/routes";
import type { DashboardSnapshotData, NotificationRow, WorkerRow } from "../../lib/types";
import { anyAnswer, button } from "../../testing";
import { busy, factoryRow, notification, outcomes, outcomesOfDay, queueRow, runRow, worker } from "../../testing/fixtures";
import { DismissCommand } from "../notifications/queries";
import { FactoryShape } from "./components/factories";
import { NameField, NewQueueButton } from "./components/queues";
import { DashboardPage } from "./dashboard-page";
import { BackupDbCommand, CreateQueueCommand, DrainWorkerCommand, QueueActionCommand, readAgain } from "./queries";

const { attr, text } = Locator;
const { role } = HtmlLocator;
const TODAY = "2026-12-23";
const timeZone = "Europe/London";
const CLOCK = "workbench/DashboardClock";
/** Twenty past three on the day that the outcomes are of. */
const now = { _tag: "Ticked" as const, now: Date.parse(outcomes.until), timeZone };

const queue = queueRow("default", { running: 1 });
const snapshot: DashboardSnapshotData = {
  queues: [queue, { ...queue, id: "gpu", status: "paused" }],
  workers: [worker("studio-1"), worker("studio-2", { status: "draining" })],
  factories: [factoryRow("articles", { name: "Articles", workflow_name: "article", workflow_version: 2 }), factoryRow("clips", { name: "Clips" })],
  recentRuns: [runRow({ title: "Tides", rubric_score: 91, started_at: "2026-12-23T03:00:00Z" })],
  analytics: { bucketCounts: { all: 1042, "in-flight": 2, queued: 1300, "human-approval": 7 } },
  config: {
    alerts: { fromAddress: "", toAddress: "", dedupeCooldownMinutes: 30, andonConsecutiveFailures: 3 },
    spend: { enforced: true, perRunMaxMillicents: null, dailyUtcMaxMillicents: 500_000, allowedBilledProviders: [] },
  },
  configWarnings: [],
  version: "0.1.0+154221e",
  spendTodayMillicents: 100_000,
};
type Search = Parameters<typeof readDateRange>[0];
const told = (search: Search = {}, answer = outcomes) => ({ of: { range: readDateRange(search, TODAY), timeZone }, outcomes: answer });

/** The page once it knows what day it is, and nothing yet of what came of the runs. Where the work goes is on its way unless a test says what came. */
const opened = (search: Search = {}, over: Partial<DashboardSnapshotData> = {}) => HtmlScene.start(DashboardPage, search).loaded("snapshot", { ...snapshot, ...over }).loaded("notifications", []).subscription(CLOCK, now).keepPending("diagnostics");
const open = (over: Partial<DashboardSnapshotData> = {}) => opened({}, over).loaded("outcomes", told());
const section = (name: string) => role("region", { name });
/** How many times a part that keeps its own state is on the page. */
const drawnBy = (component: object, node: Locator.Node): number => ("component" in node && node.component === component ? 1 : 0) + (node.children ?? []).reduce((sum, child) => sum + drawnBy(component, child), 0);

describe("where the work goes", () => {
  const asked = (search: Search) => HtmlScene.start(DashboardPage, search).loaded("snapshot", snapshot).loaded("notifications", []).subscription(CLOCK, now).queryInfo.find(({ name }) => name === "diagnostics")?.args;

  it("is asked for the days of the page and those that they are held against, and not for more than a quarter", () => {
    expect(asked({})).toEqual({ from: TODAY, to: TODAY, timeZone, compareFrom: "2026-12-22", compareTo: "2026-12-22" });
    expect(asked({ from: "2026-12-01", to: "2026-12-10", compare: "none" })).toEqual({ from: "2026-12-01", to: "2026-12-10", timeZone, compareFrom: null, compareTo: null });
    expect(asked({ from: "2026-01-01", to: TODAY })).toBeUndefined();
  });

  it("shows each factory and each component once it is known, and nothing before", () => {
    const flow = { started: 1, finished: 1, finishedPerHour: 0.5, passed: 1, failed: 0, calledOff: 0, took: null, waited: null, steps: [], end: "2026-12-24T00:00:00.000Z" };
    const render = { kind: "render", source: "span" as const, within: "step" as const, program: "renderer", model: null, ended: 2, endedPerHour: 1, cacheHits: 0, failed: 0, retries: 0, took: null, waited: null, totalMs: null, failures: [] };
    const work = { gpuMs: 60_000, spentMillicents: 0, costPerPassedMillicents: 0, components: [render] };
    const waiting = { queued: 0, running: 0, asleep: 0, waitingForPerson: 0, longestQueuedSince: null };
    open()
      .expect(section("Where the work goes"))
      .toBeAbsent()
      .loaded("diagnostics", {
        by: "hour" as const,
        until: outcomes.until,
        all: { now: waiting, range: { ...flow, ...work }, compared: null },
        factories: [{ factoryId: "articles", now: waiting, range: { ...flow, ...work, workflowSteps: [], failures: [] }, compared: null }],
      })
      .expect(section("Where the work goes"))
      .toHaveText(/articles\s*Started\s*1\s*Finished\s*1 \(0\.5\/h\)/)
      .expect(section("Components"))
      .toHaveText(/render · renderer\s*a part of a step\s*2 \(1\/h\)/);
  });
});

describe("what is true now", () => {
  const list = role("list", { name: "Right now" });

  it("is told apart from any range, with the way to each", () => {
    open().expect(list).toHaveText(/^2 running\s*1,300 queued or waiting\s*7 waiting for you\s*1 of 2 workers online\s*\$1\.00 of \$5\.00 spent today \(UTC\)$/);
    open().click(role("link", { name: "7 waiting for you" })).expectHas(navigatePush(WorkbenchRoute.Annotate({ search: {} })));
    open().click(role("link", { name: "2 running" })).expectHas(navigatePush(WorkbenchRoute.Queue({ search: { bucket: "in-flight" } })));
    open().click(role("link", { name: "1,300 queued or waiting" })).expectHas(navigatePush(WorkbenchRoute.Queue({ search: { bucket: "queued" } })));
  });

  it("says nothing of a limit that does not count", () => {
    open({ config: { ...snapshot.config, spend: { ...snapshot.config.spend, enforced: false } } }).expect(list).toHaveText(/workers online$/).expect(text("Spending has no daily limit")).toExist();
    open({ config: { ...snapshot.config, spend: { ...snapshot.config.spend, perRunMaxMillicents: 100_000, dailyUtcMaxMillicents: null } } }).expect(text("Spending has no daily limit")).toExist();
    open().expect(text("Spending has no daily limit")).toBeAbsent();
  });

  it("leaves a link that is opened in a new tab to the browser", () => {
    open().fire(role("link", { name: "2 running" }), "click", { button: 0, x: 0, y: 0, shift: false, ctrl: false, alt: false, meta: true, pointerId: 1, pointerType: "mouse" }).expectIgnored();
  });
});

describe("what needs attention", () => {
  const told = (...notifications: ReadonlyArray<NotificationRow>) => open().loaded("notifications", notifications);

  it("is what is still open, since when, until it is dismissed", () => {
    told(notification(), notification({ id: "alert-2", title: "An old one", acknowledged: 1 }), notification({ id: "alert-3", title: "It was mended", needs_you: 0 }))
      .expect(section("Needs your attention")).toHaveText(/Over budget\s*2 hours ago\s*Nothing more is started today\./)
      .expect(text("An old one")).toBeAbsent()
      .expect(text("It was mended")).toBeAbsent()
      .click(button("Dismiss"))
      .expectHas(DismissCommand.make({ alertId: "alert-1" }).pipe(anyAnswer));
  });

  it("has the newest three in view, and the others folded away", () => {
    const alerts = ["one", "two", "three", "four", "five"].map((title) => notification({ id: title, title }));
    const folded = Locator.tag("details").pipe(Locator.inside(section("Needs your attention")));
    told(...alerts).expect(folded).toHaveText(/^2 more\s*four.*five/).expect(button("Dismiss")).toHaveCount(3);
    told(...alerts.slice(0, 3)).expect(folded).toBeAbsent();
  });

  it("takes no room while there is nothing", () => {
    told().expect(section("Needs your attention")).toBeAbsent();
  });
});

describe("what came of the runs", () => {
  const asked = (search: Search) => opened(search).queryInfo.find(({ name }) => name === "outcomes")?.args;

  it("is of today until the address says other days, and asked for once it is known what day it is", () => {
    expect(HtmlScene.start(DashboardPage, {}).queryInfo.find(({ name }) => name === "outcomes")?.args).toBeUndefined();
    expect(asked({})).toEqual({ range: usualRange("today", "before", TODAY), timeZone });
    expect(asked({ range: "last-7-days", compare: "year" })).toEqual({ range: usualRange("last-7-days", "year", TODAY), timeZone });
    expect(asked({ from: "soon" })).toEqual({ range: usualRange("today", "before", TODAY), timeZone });
  });

  it("has figures with how they changed, and a chart of the runs and one of the scores", () => {
    const today = section("Today");
    open()
      .expect(today).toHaveText(/Compared with yesterday, by this time/)
      .expect(today).toHaveText(/Runs finished\s*12\s*\+1 from yesterday/)
      .expect(today).toHaveText(/Average score\s*86\.4\s*\+1\.2 from yesterday/)
      .expect(today).toHaveText(/Money spent/);
    expect(drawnBy(LineChart, open().root)).toBe(2);
  });

  it("goes to the address of the days that are chosen, and keeps nothing else there", () => {
    const chosen = usualRange("last-week", "none", TODAY);
    open().childEmit(DateRangePicker, DateRangePickerEvents.Chose({ range: chosen })).expectHas(navigatePush(WorkbenchRoute.Dashboard({ search: { range: "last-week", compare: "none" } })));
    opened({ range: "last-week" })
      .loaded("outcomes", told({ range: "last-week" }))
      .childEmit(DateRangePicker, DateRangePickerEvents.Chose({ range: usualRange("today", "before", TODAY) }))
      .expectHas(navigatePush(WorkbenchRoute.Dashboard({ search: {} })));
  });

  it("stays in view, dimmer, while other days are on their way, and not while the same are read again", () => {
    const shown = attr("aria-busy", "true");
    open().expect(shown).toBeAbsent().loaded("outcomes", told(), { waiting: true }).expect(shown).toBeAbsent();
    opened({ range: "yesterday" })
      .loaded("outcomes", told(), { waiting: true })
      .expect(shown).toExist()
      .expect(section("Today")).toExist()
      .loaded("outcomes", told({ range: "yesterday" }, { ...outcomes, until: outcomes.range.end }))
      .expect(shown).toBeAbsent()
      .expect(section("Yesterday")).toHaveText(/Compared with the day before/);
  });

  it("says why it cannot be read, above what was read before", () => {
    const failed = opened().loadFailed("outcomes", busy);
    failed.expect(role("alert")).toHaveText(/Busy/).click(button("Try again")).expectHas(readAgain);
    open().loadFailed("outcomes", busy).expect(role("alert")).toHaveText(/Busy/).expect(section("Today")).toHaveText(/Runs finished/);
    open().loadFailed("snapshot", busy).expect(role("alert")).toHaveText(/Busy/).expect(text("2 running")).toExist();
  });

  it("has no change where there was nothing before", () => {
    opened().loaded("outcomes", told({}, { ...outcomes, compared: outcomesOfDay("2026-12-22", {}) })).expect(section("Today")).toHaveText(/Runs finished\s*12\s*Passed\s*9/);
  });
});

describe("the latest runs", () => {
  it("are listed with whose they are and since when, and open on a click", () => {
    const run = Locator.tag("tr").pipe(Locator.inside(Locator.tag("tbody")));
    open().expect(run).toHaveText(/Tides\s*Articles.*passed.*91.*20 minutes ago/).click(run).expectHas(openRun("run_1"));
    const madeAt = (attempts: number, status: string) => open({ recentRuns: [runRow({ status, attempts, started_at: null, created_at: "2026-12-23T03:15:00Z" })] }).expect(run);
    madeAt(0, "queued").toHaveText(/Queued 5 minutes ago$/);
    // The events that say when it began are cleaned up after a while.
    madeAt(1, "passed").toHaveText(/^(?!.*Queued).*5 minutes ago$/s);
    open().click(role("link", { name: "All 1,042 runs" })).expectHas(navigatePush(WorkbenchRoute.Workflows({ search: {} })));
  });

  // A judge in code that takes a mean gave "86.66666666666667/100".
  it("have a score to one decimal", () => {
    open({ recentRuns: [runRow({ rubric_score: 260 / 3 })] }).expect(text("86.7/100")).toExist();
  });

  it("are missed only until there is one", () => {
    open({ recentRuns: [], analytics: { bucketCounts: {} } }).expect(section("Latest runs")).toHaveText(/No runs yet/).expect(role("link", { name: /^All / })).toBeAbsent();
  });
});

describe("the queues", () => {
  const queues = section("Queues");

  it("say what they do, and how they stand when that is not as usual", () => {
    open().expect(queues).toHaveText(/default\s*1 running\. Up to 4 at once\..*Pause.*gpu.*paused.*Resume/).expect(queues).toHaveText(/^(?!.*active)/);
  });

  it("say why one takes a run at a time, until an operator pauses it", () => {
    const failing = { ...queue, consecutive_failures: 3, last_failure_sig: "render_timeout", limit: 1 };
    const why = text("Slowed to one run at a time: 3 runs in a row failed the same way (render_timeout)");
    open({ queues: [failing] }).expect(why).toExist();
    open({ queues: [{ ...failing, status: "paused" }] }).expect(why).toBeAbsent().expect(text("paused")).toExist();
    open({ queues: [queue] }).expect(why).toBeAbsent();
  });

  it("can be paused and resumed", () => {
    open().click(button("Pause")).expectHas(QueueActionCommand.make({ queueId: "default", action: "pause" }).pipe(anyAnswer));
    open().click(button("Resume")).expectHas(QueueActionCommand.make({ queueId: "gpu", action: "resume" }).pipe(anyAnswer));
  });

  const name = HtmlLocator.label("Name");

  /** The form of a new one, once it has the focus. */
  const drafted = () => open().click(button("New queue")).expectHas(HtmlCommand.focus(NameField, () => Component.noop)).resolve(HtmlCommand.Focus, { found: true });
  const toButton = HtmlCommand.focus(NewQueueButton, () => Component.noop);

  it("are joined by a new one", () => {
    drafted()
      .type(name, "renders")
      .type(HtmlLocator.label("Runs at once"), "2")
      .click(button("Create queue"))
      .expectHas(CreateQueueCommand.make({ id: "renders", maxConcurrency: 2 }).pipe(anyAnswer));
  });

  it("keep the focus where it is while a new one is made, for when that fails", () => {
    drafted().type(name, "renders").click(button("Create queue")).keepPending(CreateQueueCommand).expect(button("Create queue")).toHaveAttribute("aria-disabled", "true").expect(button("Cancel")).toBeDisabled()
      .fail(CreateQueueCommand, busy).sent(ToastProvider, toast.error({ id: "dash-err", title: "That did not work", description: "Busy" })).expect(name).toHaveValue("renders").expect(button("Create queue")).toBeDisabled(false);
  });

  it("give the focus back to where their form was opened, and leave it alone while somebody types", () => {
    drafted().type(name, "r").expectNone().click(button("Cancel")).expectHas(toButton).expect(name).toBeAbsent();
  });

  // Any action that went well once closed the form and threw its text away.
  it("keep the form of a new one until it is made, whatever else ends", () => {
    drafted()
      .loaded("notifications", [notification()])
      .type(name, "renders")
      .click(button("Dismiss"))
      .resolve(DismissCommand, { ok: true, id: "alert-1" })
      .loaded("notifications", [])
      .sent(ToastProvider, toast.success({ id: "dash-Dismissed", title: "Dismissed" }))
      .resolve(HtmlCommand.Focus, { found: true })
      .expect(name).toHaveValue("renders")
      .click(button("Create queue"))
      .resolve(CreateQueueCommand, { ok: true, queue, configSynced: true, configPath: "config.toml" })
      .sent(ToastProvider, toast.success({ id: "dash-The queue renders is there", title: "The queue renders is there" }))
      .expectHas(toButton)
      .expect(name).toBeAbsent();
  });
});

describe("the workers", () => {
  const load: WorkerRow["load"] = {
    queues: [
      { name: "agent", resource: "provider", limit: 4, slots: 4, running: 1, waiting: 0 },
      { name: "gpu:light", resource: "gpu", limit: 2, slots: 3, running: 2, waiting: 5 },
    ],
    cpuBusy: 0.426,
    gpuBusy: 0.91,
    gpuMemoryFull: 0.6,
    gpuMemoryTotalGb: 23.99,
  };
  const workers = section("Workers");
  const show = (over: Partial<WorkerRow>, version: string | null = snapshot.version) => open({ workers: [worker("studio-1", { host_slug: "studio", ...over })], version });
  const meter = (what: string) => role("meter", { name: `${what} of studio-1` });

  it("say what they do, where they are and what is free there", () => {
    show({ in_flight: 1, version: "0.1.0+154221e", ram_free_gb: 80.72, disk_free_gb: 178.48 })
      .expect(workers).toHaveText(/studio-1.*1 running\. Up to 2 at once\..*On studio, with version 0\.1\.0\+154221e\. 80\.7 GB of memory and 178 GB of disk free\./);
    show({ name: "The big one" }).expect(workers).toHaveText(/The big one\s*studio-1/);
  });

  it("say when they were last heard from once they are gone, and that others finish what they have", () => {
    show({ status: "offline", last_heartbeat_at: "2026-12-23T01:20:00Z" }).expect(workers).toHaveText(/offline.*Last heard from 2 hours ago\./).expect(button("Stop new work")).toBeAbsent();
    show({ status: "draining" }).expect(workers).toHaveText(/draining.*Takes no new work, and finishes what it has\./).expect(button("Stop new work")).toBeAbsent();
  });

  it("can be told to take nothing new", () => {
    show({}).click(button("Stop new work")).expectHas(DrainWorkerCommand.make({ workerId: "studio-1" }).pipe(anyAnswer));
  });

  it("say when their version is not the control plane's", () => {
    const differs = text("Not the control plane's version (0.1.0+154221e). Update this machine, or start the worker again.");
    show({ version: "0.1.0+154221e" }).expect(differs).toBeAbsent();
    show({ version: "0.1.0+5319519" }).expect(differs).toExist();
    show({ version: null }).expect(workers).toHaveText(/On studio, with an unknown version\./).expect(differs).toExist();
    show({ version: "0.1.0+5319519", status: "offline" }).expect(differs).toBeAbsent();
    show({}, null).expect(text("control plane's version")).toBeAbsent();
  });

  it("show how busy their processor and GPU are, as a bar and as a number", () => {
    show({ load })
      .expect(meter("Processor")).toHaveAttribute("aria-valuetext", "43%").expect(text("43%")).toExist()
      .expect(meter("GPU")).toHaveAttribute("aria-valuetext", "91%")
      .expect(meter("GPU memory")).toHaveAttribute("aria-valuetext", "60% of 24 GB");
  });

  it("have their own queues by what these use up", () => {
    show({ load }).expect(role("list", { name: "Queues of studio-1" })).toHaveText(/^gpu:light\s*GPU\s*2 running, 5 queued\. Up to 2 at once.*agent\s*Provider\s*1 running\. Up to 4 at once\.$/);
  });

  it("say in words what is not known", () => {
    show({ load: null }).expect(text("How busy it is comes with its next report. An older version never says.")).toExist().expect(role("meter")).toBeAbsent();
    show({ load: { queues: [], cpuBusy: 0 } })
      .expect(role("meter")).toHaveCount(1)
      .expect(workers).toHaveText(/GPU\s*Cannot be read/)
      .expect(text("GPU memory")).toBeAbsent()
      .expect(text("It has no queues of its own.")).toExist();
    show({ load: { queues: [], cpuBusy: 1.2, gpuBusy: 0, gpuMemoryFull: 0.5 } }).expect(meter("Processor")).toHaveAttribute("aria-valuetext", "100%").expect(meter("GPU memory")).toHaveAttribute("aria-valuetext", "50%");
  });

  it("have their last figures folded away once they are gone", () => {
    const last = Locator.tag("details").pipe(Locator.inside(workers));
    show({ load, status: "offline" }).expect(last).toHaveText(/^What it last reported.*Processor/);
    show({ load }).expect(last).toBeAbsent();
    show({ load: null, status: "offline" }).expect(last).toBeAbsent();
  });

  it("are asked for while there is none", () => {
    open({ workers: [] }).expect(workers).toHaveText(/No worker yet.*pnpm factorify worker start/).expect(text("No worker online")).toExist();
  });
});

describe("the factories", () => {
  const list = section("Factories");

  it("lead to their pages, and say which are stopped", () => {
    const stopped = { by: "operator", reason: "", at: "2026-12-23T03:00:00Z", changed: null, trialRunId: null } as const;
    open({ factories: [factoryRow("articles", { name: "Articles", stopped }), factoryRow("clips", { name: "Clips", stopped: null })] })
      .expect(list).toHaveText(/Articles.*stopped.*Clips/)
      .expect(text("stopped")).toHaveCount(1)
      .click(role("link", { name: "Articles" }))
      .expectHas(navigatePush(factoryPage("articles")));
  });

  it("name the workflow that makes their runs, or say that they have none", () => {
    open().expect(list).toHaveText(/Articles.*article@2.*Clips.*No workflow, so it can take no runs/);
  });

  it("show the latest run of one at a time, once it is asked for", () => {
    const show = button("Latest run of Articles");
    const page = open();
    expect(drawnBy(FactoryShape, page.root)).toBe(0);
    page.click(show).expect(show).toHaveAttribute("aria-expanded", "true");
    expect(drawnBy(FactoryShape, page.root)).toBe(1);
    page.click(show).expect(show).toHaveAttribute("aria-expanded", "false");
    expect(drawnBy(FactoryShape, page.root)).toBe(0);
  });
});

describe("the foot", () => {
  it("says which version the control plane runs, unless it is too old to know", () => {
    open().expect(text("Version 0.1.0+154221e")).toExist();
    open({ version: null }).expect(text("Version")).toBeAbsent();
  });

  it("makes a backup", () => {
    open().click(button("Back up now")).fail(BackupDbCommand, busy).sent(ToastProvider, toast.error({ id: "dash-err", title: "That did not work", description: "Busy" }));
  });

  it("has one quiet notice of the settings that do not count, and none when they all do", () => {
    const gone = { line: 7, setting: "storage.r2_bucket", message: "storage.r2_bucket does nothing any more. Set R2_BUCKET in the environment instead." };
    const wrong = { line: 12, setting: "queues.max_concurrency", message: "queues.max_concurrency cannot be 90, so 3 is used." };
    const show = (...configWarnings: DashboardSnapshotData["configWarnings"]) => open({ configWarnings });
    show().expect(text("in config.toml")).toBeAbsent();
    show(gone).expect(text("1 setting in config.toml does not work as written")).toExist();
    show(gone, wrong)
      .expect(text("2 settings in config.toml do not work as written")).toExist()
      .expect(text(`Line 7: ${gone.message}`)).toExist()
      .expect(text(`Line 12: ${wrong.message}`)).toExist()
      .expect(role("alert")).toBeAbsent();
  });
});
