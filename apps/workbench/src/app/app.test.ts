import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { expect, it } from "vitest";
import { App, RouteContent } from "./app";
import { AnnotationsPage } from "../features/review/annotations-page";
import { ApprovalsPage } from "../features/review/approvals-page";
import { BanditsPage } from "../features/bandits/bandits-page";
import { BenchmarksPage } from "../features/benchmarks/benchmarks-page";
import { DashboardPage } from "../features/dashboard/dashboard-page";
import { FactoryPage } from "../features/factories/factory-page";
import { NotificationsPage } from "../features/notifications/notifications-page";
import { AuditPage, EventsPage, SessionsPage } from "../features/ops/ops-pages";
import { ProvidersPage } from "../features/providers/providers-page";
import { QueuePage } from "../features/queues/queue-page";
import { ReviewQueuePage } from "../features/review/review-queue-page";
import { SchedulesPage } from "../features/schedules/schedules-page";
import { WorkflowDetailPage } from "../features/runs/workflow-detail-page";
import { WorkflowsPage } from "../features/runs/workflows-page";
import { refresh, RefreshTagsCommand } from "../lib/queries";
import { navigatePush, WorkbenchRoute, type WorkbenchRouteValue } from "../lib/routes";
import type { RefreshScope } from "../lib/tags";
import { notification } from "../testing/fixtures";

const shown = (route: WorkbenchRouteValue) => expect(HtmlScene.start(RouteContent, { route }).root);

it("each address shows its page", () => {
  shown(WorkbenchRoute.Dashboard({ search: {} })).toHaveProperty("component", DashboardPage);
  shown(WorkbenchRoute.NotFound({ params: { "*": "nowhere" } })).toHaveProperty("component", DashboardPage);
  shown(WorkbenchRoute.Workflows({ search: {} })).toHaveProperty("component", WorkflowsPage);
  shown(WorkbenchRoute.Factory({ params: { factoryId: "articles" } })).toMatchObject({ component: FactoryPage, key: "articles", props: { factoryId: "articles" } });
  shown(WorkbenchRoute.Notifications()).toHaveProperty("component", NotificationsPage);
  shown(WorkbenchRoute.Schedules()).toHaveProperty("component", SchedulesPage);
  shown(WorkbenchRoute.Queue({ search: {} })).toHaveProperty("component", QueuePage);
  shown(WorkbenchRoute.Annotate({ search: {} })).toHaveProperty("component", ReviewQueuePage);
  shown(WorkbenchRoute.AnnotateRun({ params: { runId: "run-1" }, search: {} })).toHaveProperty("component", ReviewQueuePage);
  shown(WorkbenchRoute.Annotations({ search: {} })).toHaveProperty("component", AnnotationsPage);
  shown(WorkbenchRoute.Benchmarks({ search: {} })).toHaveProperty("component", BenchmarksPage);
  shown(WorkbenchRoute.Bandits({ search: {} })).toHaveProperty("component", BanditsPage);
  shown(WorkbenchRoute.Events({ search: {} })).toHaveProperty("component", EventsPage);
  shown(WorkbenchRoute.Sessions({ search: {} })).toHaveProperty("component", SessionsPage);
  shown(WorkbenchRoute.Approvals()).toHaveProperty("component", ApprovalsPage);
  shown(WorkbenchRoute.Providers({ search: {} })).toHaveProperty("component", ProvidersPage);
  shown(WorkbenchRoute.Audit({ search: {} })).toHaveProperty("component", AuditPage);
});

it("a page is told all that its search says, and nothing for what is empty", () => {
  const table = { q: "ratio", sort: "status", dir: "asc", page: "2", pageSize: "10", cursor: "c1" };
  shown(WorkbenchRoute.Dashboard({ search: { range: "last-7-days", from: "", compare: "year" } })).toHaveProperty("props", { range: "last-7-days", compare: "year" });
  shown(WorkbenchRoute.Workflows({ search: { ...table, factory: "", status: "passed", rootsOnly: "true" } })).toHaveProperty("props", { ...table, status: "passed", rootsOnly: "true" });
  shown(WorkbenchRoute.Queue({ search: { q: "", bucket: "queued", factory: "example", stage: "draft" } })).toHaveProperty("props", { bucket: "queued", factory: "example", stage: "draft" });
  shown(WorkbenchRoute.Annotate({ search: { factory: "example", queue: "unjudged" } })).toHaveProperty("props", { factory: "example", queue: "unjudged" });
  shown(WorkbenchRoute.AnnotateRun({ params: { runId: "run-1" }, search: { factory: "" } })).toHaveProperty("props", { runId: "run-1" });
  shown(WorkbenchRoute.Annotations({ search: { ...table, factory: "example", run: "run-1", verdict: "bad", tag: "" } })).toHaveProperty("props", { ...table, factory: "example", run: "run-1", verdict: "bad" });
  shown(WorkbenchRoute.Benchmarks({ search: { suiteId: "suite-1" } })).toHaveProperty("props", { suiteId: "suite-1" });
  shown(WorkbenchRoute.Bandits({ search: { factory: "example" } })).toHaveProperty("props", { factory: "example" });
  shown(WorkbenchRoute.Events({ search: { type: "run.started" } })).toHaveProperty("props", { type: "run.started" });
  shown(WorkbenchRoute.Sessions({ search: { runId: "run-1" } })).toHaveProperty("props", { runId: "run-1" });
  shown(WorkbenchRoute.Providers({ search: { provider: "claude" } })).toHaveProperty("props", { provider: "claude" });
});

it("a run's page is made anew for each run", () => {
  const detail = WorkbenchRoute.WorkflowDetail({ params: { runId: "run-1" }, search: { tab: "timeline", stage: "draft", session: "" } });
  shown(detail).toMatchObject({ component: WorkflowDetailPage, key: "run-1" });
  shown(detail).toHaveProperty("props", { runId: "run-1", tab: "timeline", stage: "draft" });
  shown(WorkbenchRoute.LegacyRunDetail({ params: { runId: "run-1" } })).toMatchObject({ component: WorkflowDetailPage, key: "run-1", props: { runId: "run-1" } });
});

it("counts the reviews that wait beside the queue, which opens on them", () => {
  const review = { id: "appr_1", run_id: "run-1", factory_id: "example", gate_id: "approve", mode: "human", status: "pending", decision: null, reviewer: null, note: null, rewind_to_stage: null, created_at: "2026-12-21T07:00:00Z", resolved_at: null, annotation_id: null };
  HtmlScene.start(App, { route: WorkbenchRoute.Providers({ search: {} }) })
    .loaded("approvals", [review, { ...review, id: "appr_2" }])
    .loaded("notifications", [])
    .expect(HtmlLocator.role("link", { name: /^Queue/ })).toHaveText(/^Queue\s*2$/)
    .click(HtmlLocator.role("link", { name: /^Queue/ }))
    .expectHas(navigatePush(WorkbenchRoute.Queue({ search: { bucket: "human-approval" } })));
});

it("counts what waits for a person beside the notifications, on a phone too", () => {
  HtmlScene.start(App, { route: WorkbenchRoute.Providers({ search: {} }) })
    .loaded("approvals", [])
    .loaded("notifications", [notification(), notification({ id: "alert-2", acknowledged: 1 }), notification({ id: "alert-3", needs_you: 0 })])
    .expect(HtmlLocator.role("link", { name: /^Notifications/ })).toHaveCount(2)
    .expect(HtmlLocator.role("link", { name: /^Notifications\s*1$/ })).toExist()
    .expect(HtmlLocator.role("link", { name: "Notifications" })).toHaveText("1")
    .click(HtmlLocator.role("link", { name: "Notifications" }))
    .expectHas(navigatePush(WorkbenchRoute.Notifications()));
});

it("does not say that there are a hundred notifications when the list of them just stops there", () => {
  HtmlScene.start(App, { route: WorkbenchRoute.Providers({ search: {} }) })
    .loaded("approvals", [])
    .loaded("notifications", Array.from({ length: 100 }, (_, n) => notification({ id: `alert-${n}` })))
    .expect(HtmlLocator.role("link", { name: "Notifications" })).toHaveText("99+");
});

// Whatever happened while the event stream was down stayed unseen: the dashboard, the queues and the approvals.
it("reads everything again once the event stream is back, and nothing when it first connects", () => {
  const first = HtmlScene.start(App, { route: WorkbenchRoute.Providers({ search: {} }) }).keepPending("approvals").keepPending("notifications").subscription("workbench/SseEvents", { _tag: "SseConnected" });
  expect(first.pending).toEqual([]);
  first.subscription("workbench/SseEvents", { _tag: "SseConnected" }).expectHas(refresh("all"));
});

// An open page went on saying that a run was running and all workers were online, long after the control plane was gone.
it("says that a page may be out of date once the connection is lost and cannot be made again, until it is back", () => {
  const page = HtmlScene.start(App, { route: WorkbenchRoute.Providers({ search: {} }) }).keepPending("approvals").keepPending("notifications");
  const notice = () => page.expect(HtmlLocator.role("status"));
  page.subscription("workbench/SseEvents", { _tag: "SseConnected" }).subscription("workbench/SseEvents", { _tag: "SseLost" });
  notice().toHaveText("");
  page.subscription("workbench/SseEvents", { _tag: "SseLost" });
  notice().toHaveText(/^No connection to Factorify/);
  page.subscription("workbench/SseEvents", { _tag: "SseConnected" });
  notice().toHaveText("");
});

// A browser lets all its tabs hold six connections to one address, so the seventh tab with a stream of its own never loaded.
it("listens to the control plane's events only while the page can be seen", () => {
  const page = HtmlScene.start(App, { route: WorkbenchRoute.Providers({ search: {} }) }).keepPending("approvals").keepPending("notifications");
  expect(page.subscriptions).toContain("workbench/SseEvents");
  expect(page.visibility(false).subscriptions).not.toContain("workbench/SseEvents");
  expect(page.visibility(false).visibility(true).subscriptions).toContain("workbench/SseEvents");
});

it("reads again what the control plane's events made stale", () => {
  HtmlScene.start(App, { route: WorkbenchRoute.Providers({ search: {} }) }).keepPending("approvals").keepPending("notifications").subscription("workbench/SseEvents", { _tag: "Stale", scope: "annotate" })
    .expectHas(refresh("annotate"));
});

// A refresh breaks off the reads that are under way. With one each second, a read that took longer was never answered.
it("asks for nothing new until the last refresh is answered, and then for all that went stale meanwhile", () => {
  const page = HtmlScene.start(App, { route: WorkbenchRoute.Providers({ search: {} }) }).keepPending("approvals").keepPending("notifications");
  const goStale = (...scopes: ReadonlyArray<RefreshScope>) => scopes.forEach((scope) => page.subscription("workbench/SseEvents", { _tag: "Stale", scope }));
  const isRead = () => page.resolve(RefreshTagsCommand, { ok: true });

  goStale("annotate");
  isRead().expectExact(refresh("annotate")).keepPending(RefreshTagsCommand);
  goStale("conversation", "bandits", "conversation");
  page.expectExact(refresh("annotate")).loaded("approvals", []).expectExact(refresh("conversation"));
  isRead().expectExact(refresh("bandits")).keepPending(RefreshTagsCommand);
  goStale("conversation", "all", "providers");
  isRead().expectExact(refresh("all"));
  isRead().loaded("approvals", []).loaded("notifications", []).expectExact();
});
