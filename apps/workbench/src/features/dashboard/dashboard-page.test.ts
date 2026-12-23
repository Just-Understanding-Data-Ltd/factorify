import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { openRun } from "../../lib/routes";
import type { DashboardSnapshotData, WorkerRow } from "../../lib/types";
import { anyAnswer, button, choice } from "../../testing";
import { busy, runRow, worker } from "../../testing/fixtures";
import { DashboardPage } from "./dashboard-page";
import { AckAlertCommand, BackupDbCommand, CreateQueueCommand, DrainWorkerCommand, QueueActionCommand } from "./queries";

const { text } = Locator;
const { placeholder, role } = HtmlLocator;
const at = "2026-12-21T07:00:00Z";

describe("the dashboard", () => {
  const queue = {
    id: "default", kind: "intake", status: "active", min_concurrency: 1, max_concurrency: 4, cwnd: 2, ssthresh: 3,
    rtt_ewma_ms: null, consecutive_failures: 0, last_failure_sig: null, spend_cap_millicents: null, healthy_streak: 0, shrunk_at: null, updated_at: at, running: 1, limit: 4, adapting: false, last_signal: null,
  };
  const snapshot: DashboardSnapshotData = {
    queues: [queue, { ...queue, id: "gpu", status: "paused" }],
    workers: [worker("studio-1"), worker("studio-2", { status: "draining" })],
    factories: [],
    alerts: [{ id: "alert-1", dedupe_key: "budget", kind: "budget", severity: "high", title: "Over budget", detail: "Stop", from_address: "", acknowledged: 0, created_at: at }],
    recentRuns: [runRow({ title: "Tides" })],
    analytics: { bucketCounts: { all: 42, "human-approval": 7 }, scoreBuckets: [{ bucket: "<70", cnt: 1 }, { bucket: "70-79", cnt: 4 }], hourlyThroughput: [] },
    runtime: {
      uptimeSec: 60, totalRequests: 9, error4xxCount: 0, error5xxCount: 2, p50LatencyMs: 1, p95LatencyMs: 4.2, p99LatencyMs: 9, rssMb: 60, heapUsedMb: 30, sqliteDbBytes: 1, sqliteWalBytes: 1, sseSubscribers: 1,
    },
    config: {
      alerts: { fromAddress: "", toAddress: "", dedupeCooldownMinutes: 30, andonConsecutiveFailures: 3 },
      spend: { enforced: true, perRunMaxMillicents: null, dailyUtcMaxMillicents: 500_000, allowedBilledProviders: [] },
    },
    configWarnings: [],
    version: "0.1.0+154221e",
    spendTodayMillicents: 100_000,
  };
  const open = () => HtmlScene.start(DashboardPage, {}).loaded("snapshot", snapshot);

  it("counts runs, workers and spend", () => {
    for (const words of ["42", "7", "p95 4.2ms · 2 5xx", "1 / 2", "$1.0000", "Cap: $5.0000", "Spend Caps: ON"]) open().expect(text(words)).toExist();
  });

  it("says how many of all runs it lists, or that there is none", () => {
    const listed = (recentRuns: DashboardSnapshotData["recentRuns"]) => HtmlScene.start(DashboardPage, {}).loaded("snapshot", { ...snapshot, recentRuns });
    open().expect(text("Recent Workflow Runs (1 of 42)")).toExist().expect(text("Latest 1 of 42 runs")).toExist();
    listed([]).expect(text("No runs yet")).toExist();
  });

  it("says of each bar which hour it is, and of the first of each day which day", () => {
    const local = (day: number, hour: number) => new Date(2026, 11, day, hour);
    const hourOf = (instant: Date) => instant.toISOString().slice(0, 16);
    const hourlyThroughput = [local(20, 22), local(20, 23), local(22, 9)].map((instant) => ({ hour: hourOf(instant), passed: 1, failed: 0, total: 2 }));
    HtmlScene.start(DashboardPage, {})
      .loaded("snapshot", { ...snapshot, analytics: { ...snapshot.analytics, hourlyThroughput } })
      .expect(role("img", { name: "Runs of each hour" })).toHaveText(/^22Dec 20\s*23\s*09Dec 22$/);
  });

  it("lists the last runs, and opens the one that is clicked", () => {
    const run = Locator.tag("tr").pipe(Locator.inside(Locator.tag("tbody")));
    open().expect(run).toHaveText(/run_1.*Tides/).click(run).expectHas(openRun("run_1"));
  });

  it("has one quiet notice of the settings that do not count, and none when they all do", () => {
    const show = (...configWarnings: DashboardSnapshotData["configWarnings"]) =>
      HtmlScene.start(DashboardPage, {}).loaded("snapshot", { ...snapshot, alerts: [], configWarnings });
    const gone = { line: 7, setting: "storage.r2_bucket", message: "storage.r2_bucket does nothing any more. Set R2_BUCKET in the environment instead." };
    const wrong = { line: 12, setting: "queues.max_concurrency", message: "queues.max_concurrency cannot be 90, so 3 is used." };
    show().expect(text("in config.toml")).toBeAbsent();
    show(gone).expect(text("1 setting in config.toml does not work as written")).toExist();
    show(gone, wrong)
      .expect(text("2 settings in config.toml do not work as written")).toExist()
      .expect(text(`Line 7: ${gone.message}`)).toExist()
      .expect(text(`Line 12: ${wrong.message}`)).toExist()
      .expect(role("alert")).toBeAbsent();
  });

  it("says which version the control plane runs, unless it is too old to know", () => {
    open().expect(text("Version 0.1.0+154221e")).toExist();
    HtmlScene.start(DashboardPage, {}).loaded("snapshot", { ...snapshot, version: null }).expect(text("Version")).toBeAbsent();
  });

  it("says why a queue runs one at a time, until an operator pauses it", () => {
    const failing = { ...queue, consecutive_failures: 3, last_failure_sig: "render_timeout", limit: 1 };
    const why = text("Slowed to one run at a time: 3 runs in a row failed the same way (render_timeout)");
    const show = (row: typeof queue | typeof failing) => HtmlScene.start(DashboardPage, {}).loaded("snapshot", { ...snapshot, queues: [row] });
    show(failing).expect(why).toExist().expect(text("active")).toExist();
    show({ ...failing, status: "paused" }).expect(why).toBeAbsent().expect(text("paused")).toExist();
    show(queue).expect(why).toBeAbsent();
  });

  it("acts on a queue, a worker, an alert and the database", () => {
    open().click(button("Pause")).expectHas(QueueActionCommand.make({ queueId: "default", action: "pause" }).pipe(anyAnswer));
    open().click(button("Resume")).expectHas(QueueActionCommand.make({ queueId: "gpu", action: "resume" }).pipe(anyAnswer));
    open().click(button("Drain")).expectHas(DrainWorkerCommand.make({ workerId: "studio-1" }).pipe(anyAnswer));
    open().click(button("Acknowledge")).expectHas(AckAlertCommand.make({ alertId: "alert-1" }).pipe(anyAnswer));
    open().click(button("Backup DB")).fail(BackupDbCommand, busy).sent(ToastProvider, toast.error({ id: "dash-err", title: "Action failed", description: "Busy" }));
  });

  describe("on a worker", () => {
    const load: WorkerRow["load"] = {
      queues: [
        { name: "agent", resource: "provider", limit: 4, slots: 4, running: 1, waiting: 0 },
        { name: "gpu:light", resource: "gpu", limit: 2, slots: 3, running: 2, waiting: 5 },
        { name: "gpu:heavy", resource: "gpu", limit: 1, slots: 1, running: 1, waiting: 0 },
        { name: "render", resource: "general", limit: 3, slots: 3, running: 2, waiting: 0 },
      ],
      cpuBusy: 0.426,
      gpuBusy: 0.91,
      gpuMemoryFull: 0.6,
      gpuMemoryTotalGb: 23.99,
    };
    const show = (over: Partial<WorkerRow>) => HtmlScene.start(DashboardPage, {}).loaded("snapshot", { ...snapshot, workers: [worker("studio-1", over)] });
    const meter = (name: string) => role("meter", { name });
    const queuesOf = (resource: string) => Locator.tag("li").pipe(Locator.inside(role("list", { name: `${resource} queues` })));

    it("says which version it runs, and when that is not the control plane's", () => {
      const differs = text("Not the control plane's version (0.1.0+154221e). Update this machine, or start the worker again.");
      show({ version: "0.1.0+154221e" }).expect(text("studio-1 · 0.1.0+154221e")).toExist().expect(differs).toBeAbsent();
      show({ version: "0.1.0+5319519" }).expect(text("studio-1 · 0.1.0+5319519")).toExist().expect(differs).toExist();
      show({ version: null }).expect(text("studio-1 · unknown version")).toExist().expect(differs).toExist();
      show({ version: "0.1.0+5319519", status: "offline" }).expect(differs).toBeAbsent();
      HtmlScene.start(DashboardPage, {}).loaded("snapshot", { ...snapshot, version: null }).expect(text("control plane's version")).toBeAbsent();
    });

    it("shows how busy its processor and GPU are, as a bar and as a number", () => {
      show({ load })
        .expect(meter("Processor")).toHaveAttribute("aria-valuenow", "43").expect(text("43%")).toExist()
        .expect(meter("GPU")).toHaveAttribute("aria-valuenow", "91").expect(text("91%")).toExist()
        .expect(meter("GPU memory")).toHaveAttribute("aria-valuetext", "60% of 24 GB").expect(text("60% of 24 GB")).toExist();
    });

    it("groups its queues by what they use up, and adds up what runs on each", () => {
      show({ load })
        .expect(text("GPU: 3 running")).toExist()
        .expect(text("General (processor and memory): 2 running")).toExist()
        .expect(text("Provider: 1 running")).toExist()
        .expect(queuesOf("GPU")).toHaveCount(2)
        .expect(queuesOf("General")).toHaveText(/render.*running 2\/3 · 0 waiting$/)
        .expect(queuesOf("Provider")).toHaveText(/agent.*running 1\/4 · 0 waiting$/);
    });

    it("says the slots of a queue that may not use them all now, and why more can run than its limit", () => {
      const light = (limit: number) =>
        show({ load: { ...load, queues: [{ name: "gpu:light", resource: "gpu", limit, slots: 3, running: 2, waiting: 5 }] } }).expect(queuesOf("GPU"));
      light(3).toHaveText(/running 2\/3 · 5 waiting$/);
      light(2).toHaveText(/running 2\/2 · 3 slots · 5 waiting$/);
      light(1).toHaveText(/running 2\/1 · 3 slots · 5 waiting · over its limit until some finish$/);
    });

    it("says in words what is not known", () => {
      show({ load: null }).expect(text("Its queues, processor and GPU are not known: it has just started, or is an older version.")).toExist().expect(role("meter")).toBeAbsent();
      show({ load: { queues: [], cpuBusy: 0 } })
        .expect(meter("Processor")).toHaveAttribute("aria-valuenow", "0")
        .expect(role("meter")).toHaveCount(1)
        .expect(text("cannot be read")).toExist()
        .expect(text("GPU memory")).toBeAbsent()
        .expect(text("It has no worker queues.")).toExist();
      show({ load: { queues: [], cpuBusy: 1.2, gpuBusy: 0, gpuMemoryFull: 0.5 } })
        .expect(meter("Processor")).toHaveAttribute("aria-valuenow", "100")
        .expect(text("50%")).toExist();
    });

    it("says that the figures are its last ones once it is offline", () => {
      const last = text("As it last reported, before it went offline:");
      show({ load, status: "offline" }).expect(last).toExist();
      show({ load }).expect(last).toBeAbsent();
      show({ load: null, status: "offline" }).expect(last).toBeAbsent().expect(text("are not known")).toExist();
    });
  });

  it("makes a queue", () => {
    open()
      .click(button("New Queue"))
      .type(placeholder("queue-id (e.g. gpu-render)"), "renders")
      .change(choice("resource"), "resource")
      .click(button("Create"))
      .expectHas(CreateQueueCommand.make({ id: "renders", kind: "resource", maxConcurrency: 3 }).pipe(anyAnswer));
  });

  // Any action that went well once closed the form and threw its text away.
  it("keeps the form of a new queue until the queue is made, whatever else ends", () => {
    const id = placeholder("queue-id (e.g. gpu-render)");
    const made = 'Queue "renders" created (uncapped) and synced to config.toml';
    open()
      .click(button("New Queue"))
      .type(id, "renders")
      .click(button("Acknowledge"))
      .resolve(AckAlertCommand, { ok: true, id: "alert-1" })
      .sent(ToastProvider, toast.success({ id: "dash-Alert acknowledged", title: "Alert acknowledged" }))
      .expect(id).toHaveValue("renders")
      .click(button("Create"))
      .resolve(CreateQueueCommand, { ok: true, queue, configSynced: true, configPath: "config.toml" })
      .sent(ToastProvider, toast.success({ id: `dash-${made}`, title: made }))
      .expect(id).toBeAbsent();
  });
});
