/** The pages that change something: what each form and button asks of the control plane, and what the page says after. */
import { describe, expect, it } from "vitest";
import { Command, Head } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import type { BenchmarkComparisonMatrix } from "@factorify/application/control-plane/schemas";
import { toast, ToastProvider } from "./components/ui/sonner";
import { WorkbenchApiError } from "./lib/errors";
import type { DashboardSnapshotData, WebhookTriggerView, WorkerRow, WorkflowScheduleRow } from "./lib/types";
import { BenchmarksPage } from "./features/benchmarks/benchmarks-page";
import { DashboardPage } from "./features/dashboard/dashboard-page";
import { SchedulesPage } from "./features/schedules/schedules-page";
import { WebhooksSection } from "./features/schedules/webhooks-section";
import { CreateBanditArmCommand } from "./features/bandits/queries";
import { CreateBenchmarkSuiteCommand, PromoteBenchmarkArmCommand, RemoveBenchmarkCaseCommand, RunBenchmarkSuiteCommand } from "./features/benchmarks/queries";
import { AckAlertCommand, BackupDbCommand, CreateQueueCommand, DrainWorkerCommand, QueueActionCommand } from "./features/dashboard/queries";
import {
  CreateScheduleCommand,
  CreateWebhookCommand,
  DeleteScheduleCommand,
  DeleteWebhookCommand,
  TestWebhookCommand,
  ToggleWebhookCommand,
  TriggerScheduleCommand,
  UpdateScheduleCommand,
} from "./features/schedules/queries";
import { RefreshTagsCommand } from "./lib/queries";
import { navigatePush, openRun, WorkbenchRoute } from "./lib/routes";
import { anyAnswer, button, choice } from "./testing";
import { armRow, banditsData, factoryRow, frozenRun, runRow, worker } from "./testing/fixtures";

const { text } = Locator;
const { placeholder, role } = HtmlLocator;
const at = "2026-12-21T07:00:00Z";
const busy = new WorkbenchApiError({ status: 500, message: "Busy", path: "/" });

const factories = [
  factoryRow("articles", { name: "Articles", payloadFields: [{ key: "topic", label: "Topic", type: "string" }, { key: "count", label: "Count", type: "number", defaultValue: 3 }, { key: "effort", label: "Effort", type: "enum", options: ["low", "high"] }] }),
  factoryRow("clips", { name: "Clips" }),
];
const bandits = banditsData([armRow(), armRow({ id: "arm-2", slug: "warm" })]);

describe("the schedules", () => {
  const schedule: WorkflowScheduleRow = {
    id: "sch-1", name: "Daily", factory_id: "articles", queue_id: "default", arm_id: "arm-2", cron_expr: "0 7 * * *", timezone: "UTC", status: "active",
    overlap_policy: "skip", batch_size: 1, priority: "normal", payload_json: "{}", next_run_at: at, last_run_at: at, last_run_id: "run_1", total_runs: 4,
    skipped_runs: 1, buffered_pending: 0, last_error: null, created_at: at, updated_at: at, upcomingRuns: [at],
  };
  const open = () =>
    HtmlScene.start(SchedulesPage, {})
      .loaded("schedules", { schedules: [schedule, { ...schedule, id: "sch-2", name: "Weekly", status: "paused" }], presets: [{ id: "h", label: "Hourly", cronExpr: "0 * * * *", description: "" }] })
      .loaded("factories", factories)
      .loaded("bandits", bandits);

  it("say when a slot waits for the last run to end", () => {
    const page = (buffered_pending: number) =>
      HtmlScene.start(SchedulesPage, {}).loaded("schedules", { schedules: [{ ...schedule, buffered_pending }], presets: [] }).loaded("factories", factories).loaded("bandits", bandits);
    const waits = text("next run waits until the last one has ended");
    page(1).expect(waits).toExist();
    page(0).expect(waits).toBeAbsent();
  });

  it("are triggered, paused, resumed and deleted by name, and link to their last run", () => {
    const triggered = TriggerScheduleCommand.make({ scheduleId: "sch-1" }).pipe(anyAnswer);
    const first = (name: string) => Locator.make(`the first ${name}`, (root) => Locator.all(root, button(name)).slice(0, 1));
    const skipped = '"Daily" skipped: its previous runs are still active';
    open().expect(text("arm: warm")).toExist().click(first("Trigger Now")).expectHas(triggered)
      .resolve(TriggerScheduleCommand, { ok: true, scheduleId: "sch-1", scheduleName: "Daily", factoryId: "articles", queueId: "default", outcome: "skipped", createdRunIds: [], nextRunAt: at })
      .sent(ToastProvider, toast.warning({ id: `sched-${skipped}`, title: skipped }));
    open().click(button("Pause")).expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-1", status: "paused" }).pipe(anyAnswer));
    open().click(button("Resume")).expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-2", status: "active" }).pipe(anyAnswer));
    open().click(button("Delete Weekly")).expectHas(DeleteScheduleCommand.make({ scheduleId: "sch-2" }).pipe(anyAnswer));
    open().click(first("last: run_1")).expectHas(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId: "run_1" }, search: {} })));
  });

  it("are made from the form, which stays open with its words when the control plane refuses", () => {
    const form = () => open().click(button("New Schedule")).type(placeholder("e.g. Daily Morning Batch"), " Nightly ");
    const asked = { name: "Nightly", factoryId: "clips", queueId: "default", armId: "auto", cronExpr: "0 * * * *", timezone: "UTC", overlapPolicy: "buffer_one", batchSize: 50, payloadJson: "{}" } as const;
    form()
      .click(button("Hourly (0 * * * *)"))
      .change(choice("clips"), "clips")
      .change(choice("UTC"), "UTC")
      .change(choice("buffer_one"), "buffer_one")
      .type(placeholder("1"), "70")
      .click(button("Create Schedule"))
      .expectHas(CreateScheduleCommand.make(asked).pipe(anyAnswer))
      .fail(CreateScheduleCommand, busy)
      .sent(ToastProvider, toast.error({ id: "sched-err", title: "Schedule action failed", description: "Busy" }))
      .expect(placeholder("e.g. Daily Morning Batch")).toHaveValue(" Nightly ");
    form().type(role("textbox", { name: "Brief / Template Payload JSON" }), "{").expect(role("textbox", { name: "Brief / Template Payload JSON Invalid JSON" })).toExist().expect(button("Create Schedule")).toBeDisabled();
  });

  it("are for the first factory while none is picked, also when the factories could not be read again", () => {
    const form = open().click(button("New Schedule")).type(placeholder("e.g. Daily Morning Batch"), "Nightly").loadFailed("factories", busy);
    form.expect(role("combobox", { name: "Factory" })).toHaveValue("articles").click(button("Create Schedule")).expectHas(
      CreateScheduleCommand.make({ name: "Nightly", factoryId: "articles", queueId: "default", armId: "auto", cronExpr: "0 7 * * *", timezone: "Europe/London", overlapPolicy: "skip", batchSize: 1, payloadJson: "{}" }).pipe(anyAnswer),
    );
    open().click(button("New Schedule")).type(placeholder("e.g. Daily Morning Batch"), "Nightly").loaded("factories", []).expect(button("Create Schedule")).toBeDisabled();
  });

  it("can have an arm made for them, with the values typed for the factory's fields", () => {
    open()
      .click(button("New Schedule"))
      .click(button("New Arm from Typed Payload"))
      .type(role("textbox", { name: "Arm Slug" }), "sea")
      .type(role("textbox", { name: "Topic" }), "Tides")
      .change(role("combobox", { name: "Bandit Role" }), "mipro")
      .click(button("Create Arm & Select"))
      .expectHas(CreateBanditArmCommand.make({ factoryId: "articles", slug: "sea", role: "mipro", status: "active", configJson: '{"topic":"Tides","count":3}' }).pipe(anyAnswer));
  });

  it("show a choice that nobody made as not set, and send the first option once it is picked", () => {
    const form = () => open().click(button("New Schedule")).click(button("New Arm from Typed Payload")).type(placeholder("e.g. claude-bold-v2"), "sea");
    form().expect(choice("low")).toHaveValue("").expect(text("not set")).toExist();
    form()
      .change(choice("low"), "low")
      .click(button("Create Arm & Select"))
      .expectHas(CreateBanditArmCommand.make({ factoryId: "articles", slug: "sea", role: "explore", status: "active", configJson: '{"count":3,"effort":"low"}' }).pipe(anyAnswer));
  });
});

describe("the signed webhooks", () => {
  const webhook: WebhookTriggerView = {
    id: "wh-1", name: "CMS", factoryId: "articles", queueId: "default", armId: "auto", secretHint: "..ab", signatureHeader: "X-Signature", idempotencyHeader: "X-Id",
    filterRules: [], payloadMap: [], enabled: true, totalDeliveries: 4, matchedDeliveries: 2, lastDeliveryAt: null, ingestPath: "/v1/hooks/wh-1", createdAt: at, updatedAt: at,
  };
  const open = () => HtmlScene.start(WebhooksSection, {}).loaded("webhooks", [webhook]).loaded("factories", factories);

  it("are tested, paused and deleted", () => {
    open().expect(text("deliveries: 2/4")).toExist().click(button("Test")).expectHas(TestWebhookCommand.make({ triggerId: "wh-1" }).pipe(anyAnswer));
    open().click(button("Pause")).expectHas(ToggleWebhookCommand.make({ triggerId: "wh-1", enabled: false }).pipe(anyAnswer));
    open().click(button("Delete webhook")).expectHas(DeleteWebhookCommand.make({ triggerId: "wh-1" }).pipe(anyAnswer));
  });

  it("say how a test went, and warn when it queued nothing", () => {
    const tested = () => open().click(button("Test"));
    tested().resolve(TestWebhookCommand, { ok: true, status: "enqueued", detail: "Enqueued run r1" })
      .sent(ToastProvider, toast.success({ id: "wh-Enqueued run r1", title: "Enqueued run r1" }));
    tested().resolve(TestWebhookCommand, { ok: true, status: "disabled", detail: "Webhook trigger is paused" })
      .sent(ToastProvider, toast.warning({ id: "wh-Webhook trigger is paused", title: "Webhook trigger is paused" }));
  });

  it("are read again together with the factories that a new one needs", () => {
    HtmlScene.start(WebhooksSection, {}).loadFailed("webhooks", busy).loadFailed("factories", busy)
      .click(button("Retry")).expectHas(RefreshTagsCommand.make({ scope: "all" }).pipe(Command.asNoop));
  });

  it("are made from the form, and show their secret once", () => {
    open()
      .click(button("New Webhook"))
      .expect(button("Create Webhook")).toBeDisabled()
      .type(placeholder("e.g. CMS Publish or Sentry Fatal"), "Alerts")
      .change(choice("clips"), "clips")
      .type(placeholder("default"), "")
      .type(placeholder("e.g. event or data.severity"), "event")
      .type(placeholder("e.g. post.published"), "post.published")
      .click(button("Create Webhook"))
      .expectHas(CreateWebhookCommand.make({ name: "Alerts", factoryId: "clips", queueId: "default", armId: "auto", filterPath: "event", filterValue: "post.published" }).pipe(anyAnswer))
      .resolve(CreateWebhookCommand, { trigger: webhook, signingSecretOnce: "the-secret" })
      .sent(ToastProvider, toast.success({ id: "wh-ok-CMS", title: 'Created signed webhook "CMS"' }))
      .expect(text("the-secret")).toExist()
      .click(button("Dismiss"))
      .expect(text("the-secret")).toBeAbsent()
      .expect(button("Create Webhook")).toBeAbsent();
  });

  // One that was opened before the factories had loaded once named the example factory.
  it("are for the first factory while none is picked, also when the form was opened before they loaded", () => {
    const form = HtmlScene.start(WebhooksSection, {})
      .loaded("webhooks", [])
      .keepPending("factories")
      .click(button("New Webhook"))
      .type(placeholder("e.g. CMS Publish or Sentry Fatal"), "Alerts")
      .expect(button("Create Webhook")).toBeDisabled()
      .loaded("factories", factories);
    form.expect(role("combobox", { name: "Target Factory" })).toHaveValue("articles").click(button("Create Webhook"))
      .expectHas(CreateWebhookCommand.make({ name: "Alerts", factoryId: "articles", queueId: "default", armId: "auto" }).pipe(anyAnswer));
  });

  it("keep their form open, with its words, when the control plane refuses", () => {
    const name = placeholder("e.g. CMS Publish or Sentry Fatal");
    open()
      .click(button("New Webhook"))
      .type(name, "Alerts")
      .click(button("Create Webhook"))
      .fail(CreateWebhookCommand, busy)
      .sent(ToastProvider, toast.error({ id: "wh-fail", title: "Webhook action failed", description: "Busy" }))
      .expect(name).toHaveValue("Alerts");
  });
});

describe("the benchmarks", () => {
  const { suite, addedCase: frozen } = frozenRun;
  const summary = { armId: "arm-1", armSlug: "dry", caseCount: 1, avgScore: 70, deltaVsBaseline: 0, passRate: 0.5, isBaseline: true, isWinner: false };
  const matrix = { baselineArmId: "arm-1", winnerArmId: "arm-2", untriedArms: ["fresh"], cells: [], armSummaries: [summary, { ...summary, armId: "arm-2", armSlug: "warm", avgScore: 75, deltaVsBaseline: 5, isBaseline: false, isWinner: true }] };
  const summaries = ["suite-1", "suite-2"].map((id) => ({ ...suite, id, name: id, caseCount: 1, runCount: 1, lastWinnerArmId: null }));
  const listed = () => HtmlScene.start(BenchmarksPage, {}).loaded("suites", summaries).loaded("bandits", bandits).loaded("factories", factories);
  const open = (shown: BenchmarkComparisonMatrix = matrix) =>
    listed()
      .loaded("detail", { suite, cases: [frozen], runs: [{ id: "replay-1", status: "done", armIds: ["arm-1", "arm-2"], winnerArmId: "arm-2", startedAt: at, completedAt: at, matrix: shown }] });

  it("estimate the arms that are picked, and offer the best one", () => {
    open().click(button("Estimate Scores")).expectHas(RunBenchmarkSuiteCommand.make({ suiteId: "suite-1" }).pipe(anyAnswer));
    open().click(button("warm (active)")).click(button("Estimate Scores")).expectHas(RunBenchmarkSuiteCommand.make({ suiteId: "suite-1", armIds: ["arm-2"] }).pipe(anyAnswer));
    open().expect(text("+5.0")).toExist().click(button("Make Best Arm Active")).expectHas(PromoteBenchmarkArmCommand.make({ suiteId: "suite-1", armId: "arm-2" }).pipe(anyAnswer));
    open().click(button("Remove case")).expectHas(RemoveBenchmarkCaseCommand.make({ suiteId: "suite-1", caseId: "case-1" }).pipe(anyAnswer));
  });

  it("say that a score is an estimate, which arms have none, and nothing from comparisons with made-up numbers", () => {
    open().expect(text("replay-1 · estimated from past results, no arm was run")).toExist().expect(text("Not tried yet, so no score: fresh")).toExist();
    const { untriedArms: _, ...old } = matrix;
    open(old)
      .expect(text("Older comparisons held made-up numbers and are not shown. Estimate the scores again.")).toExist()
      .expect(text("+5.0")).toBeAbsent()
      .expect(button("Make Best Arm Active")).toBeAbsent();
  });

  it("open on the first suite, and show no other suite's cases while the next one loads", () => {
    expect(Story.head(listed().current)).toEqual([Head.title("Benchmarks · Factorify")]);
    // Picking the suite that is shown already asks for nothing new.
    open().click(button(/^suite-1/)).click(button("Estimate Scores")).expectHas(RunBenchmarkSuiteCommand.make({ suiteId: "suite-1" }).pipe(anyAnswer));
    open().expect(text("Tides")).toExist().click(button(/^suite-2/)).expect(text("Tides")).toBeAbsent();
  });

  it("say why a suite could not be read, and offer to try again", () => {
    listed()
      .loadFailed("detail", busy)
      .expect(text("Busy")).toExist()
      .expect(button(/^suite-2/)).toExist()
      .click(button("Retry"))
      .expectHas(RefreshTagsCommand.make({ scope: "all" }).pipe(Command.asNoop));
  });

  it("are made from the form", () => {
    open()
      .click(button("New Suite"))
      .type(placeholder("e.g. Golden 20 Production Runs"), "Silver")
      .change(choice("clips"), "clips")
      .click(button("Create Suite"))
      .expectHas(CreateBenchmarkSuiteCommand.make({ name: "Silver", factoryId: "clips", description: "" }).pipe(anyAnswer));
  });

  it("keep their form open, with its words, when the control plane refuses", () => {
    const name = placeholder("e.g. Golden 20 Production Runs");
    open()
      .click(button("New Suite"))
      .type(name, "Silver")
      .click(button("Create Suite"))
      .fail(CreateBenchmarkSuiteCommand, busy)
      .sent(ToastProvider, toast.error({ id: "bench-fail", title: "Benchmark action failed", description: "Busy" }))
      .expect(name).toHaveValue("Silver");
  });

  it("are for the first factory each time the form is opened, until another is picked", () => {
    const form = open()
      .click(button("New Suite"))
      .change(choice("clips"), "clips")
      .click(button("Cancel"))
      .click(button("New Suite"))
      .type(placeholder("e.g. Golden 20 Production Runs"), "Silver");
    form.expect(choice("clips")).toHaveValue("articles").click(button("Create Suite"))
      .expectHas(CreateBenchmarkSuiteCommand.make({ name: "Silver", factoryId: "articles", description: "" }).pipe(anyAnswer));
    form.loaded("factories", []).expect(button("Create Suite")).toBeDisabled();
  });

  // The arms that were picked for one suite were once replayed on the next.
  it("show a new suite once it is made, with none of its arms picked", () => {
    const silver = { ...suite, id: "suite-2", name: "Silver" };
    open()
      .click(button("warm (active)"))
      .click(button("New Suite"))
      .type(placeholder("e.g. Golden 20 Production Runs"), "Silver")
      .click(button("Create Suite"))
      .resolve(CreateBenchmarkSuiteCommand, { suite: silver })
      .sent(ToastProvider, toast.success({ id: "bench-suite-suite-2", title: 'Created suite "Silver"' }))
      .expect(button("Create Suite")).toBeAbsent()
      .loaded("detail", { suite: silver, cases: [frozen], runs: [] })
      .click(button("Estimate Scores"))
      .expectHas(RunBenchmarkSuiteCommand.make({ suiteId: "suite-2" }).pipe(anyAnswer));
  });
});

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
    const why = text("Slowed to one run at a time: 3 identical failures in a row (render_timeout)");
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
