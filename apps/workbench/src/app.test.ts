import { HtmlScene } from "effect/ui/html/testing";
import { expect, it } from "vitest";
import { RouteContent } from "./app";
import { AnnotatePage } from "./pages/annotate-page";
import { BanditsPage } from "./pages/bandits-page";
import { BenchmarksPage } from "./pages/benchmarks-page";
import { DashboardPage } from "./pages/dashboard-page";
import { AuditPage, EventsPage, SessionsPage } from "./pages/ops-pages";
import { ProvidersPage } from "./pages/providers-page";
import { QueuePage } from "./pages/queue-page";
import { SchedulesPage } from "./pages/schedules-page";
import { WorkflowDetailPage } from "./pages/workflow-detail-page";
import { WorkflowsPage } from "./pages/workflows-page";
import { WorkbenchRoute, type WorkbenchRouteValue } from "./routes";

const shown = (route: WorkbenchRouteValue) => expect(HtmlScene.start(RouteContent, { route }).root);

it("each address shows its page", () => {
  shown(WorkbenchRoute.Dashboard()).toHaveProperty("component", DashboardPage);
  shown(WorkbenchRoute.NotFound({ params: { "*": "nowhere" } })).toHaveProperty("component", DashboardPage);
  shown(WorkbenchRoute.Workflows({ search: {} })).toHaveProperty("component", WorkflowsPage);
  shown(WorkbenchRoute.Schedules()).toHaveProperty("component", SchedulesPage);
  shown(WorkbenchRoute.Queue({ search: {} })).toHaveProperty("component", QueuePage);
  shown(WorkbenchRoute.Annotate({ search: {} })).toHaveProperty("component", AnnotatePage);
  shown(WorkbenchRoute.AnnotateRun({ params: { runId: "run-1" }, search: {} })).toHaveProperty("component", AnnotatePage);
  shown(WorkbenchRoute.Benchmarks({ search: {} })).toHaveProperty("component", BenchmarksPage);
  shown(WorkbenchRoute.Bandits({ search: {} })).toHaveProperty("component", BanditsPage);
  shown(WorkbenchRoute.Events({ search: {} })).toHaveProperty("component", EventsPage);
  shown(WorkbenchRoute.Sessions({ search: {} })).toHaveProperty("component", SessionsPage);
  shown(WorkbenchRoute.Providers()).toHaveProperty("component", ProvidersPage);
  shown(WorkbenchRoute.Audit({ search: {} })).toHaveProperty("component", AuditPage);
});

it("a page is told all that its search says, and nothing for what is empty", () => {
  const table = { q: "ratio", sort: "status", dir: "asc", page: "2", pageSize: "10", cursor: "c1" };
  shown(WorkbenchRoute.Workflows({ search: { ...table, factory: "", status: "passed", rootsOnly: "true" } })).toHaveProperty("props", { ...table, status: "passed", rootsOnly: "true" });
  shown(WorkbenchRoute.Queue({ search: { q: "", bucket: "queued", factory: "example", stage: "draft" } })).toHaveProperty("props", { bucket: "queued", factory: "example", stage: "draft" });
  shown(WorkbenchRoute.Annotate({ search: { ...table, unannotatedOnly: "false", view: "table" } })).toHaveProperty("props", { ...table, unannotatedOnly: "false", view: "table" });
  shown(WorkbenchRoute.AnnotateRun({ params: { runId: "run-1" }, search: { view: "queue" } })).toHaveProperty("props", { runId: "run-1", view: "queue" });
  shown(WorkbenchRoute.Benchmarks({ search: { suiteId: "suite-1" } })).toHaveProperty("props", { suiteId: "suite-1" });
  shown(WorkbenchRoute.Bandits({ search: { factory: "example" } })).toHaveProperty("props", { factory: "example" });
  shown(WorkbenchRoute.Events({ search: { type: "run.started" } })).toHaveProperty("props", { type: "run.started" });
  shown(WorkbenchRoute.Sessions({ search: { runId: "run-1" } })).toHaveProperty("props", { runId: "run-1" });
});

it("a run's page is made anew for each run", () => {
  const detail = WorkbenchRoute.WorkflowDetail({ params: { runId: "run-1" }, search: { tab: "dag", stage: "draft", session: "" } });
  shown(detail).toMatchObject({ component: WorkflowDetailPage, key: "run-1" });
  shown(detail).toHaveProperty("props", { runId: "run-1", tab: "dag", stage: "draft" });
  shown(WorkbenchRoute.LegacyRunDetail({ params: { runId: "run-1" } })).toMatchObject({ component: WorkflowDetailPage, key: "run-1", props: { runId: "run-1" } });
});
