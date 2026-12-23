import { Schema, Stream } from "effect";
import { Head, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { WorkbenchShell } from "@wb/components/shell/workbench-shell";
import { Toaster, ToastProvider } from "@wb/components/ui/sonner";
import { filled } from "@wb/domain/table-url-state";
import { refreshScopeForEvent, refreshScopeOnStreamConnect } from "@wb/domain/live-events";
import { makeOnePlayer } from "@wb/lib/one-player";
import { makeSseStream } from "@wb/lib/sse-stream";
import { AnnotationsPage } from "@wb/pages/annotations-page";
import { BanditsPage } from "@wb/pages/bandits-page";
import { BenchmarksPage } from "@wb/pages/benchmarks-page";
import { ComparisonPage } from "@wb/pages/comparison-page";
import { DashboardPage } from "@wb/pages/dashboard-page";
import { AuditPage, EventsPage, SessionsPage } from "@wb/pages/ops-pages";
import { ProvidersPage } from "@wb/pages/providers-page";
import { QueuePage } from "@wb/pages/queue-page";
import { ReviewQueuePage } from "@wb/pages/review-queue-page";
import { SchedulesPage } from "@wb/pages/schedules-page";
import { WorkflowDetailPage } from "@wb/pages/workflow-detail-page";
import { WorkflowsPage } from "@wb/pages/workflows-page";
import { ApprovalsQuery, loadedOr, refresh } from "@wb/queries";
import { navigatePush, WorkbenchRoute } from "@wb/routes";

export const RouteContent = Html.component({
  name: "WorkbenchRouteContent",
  props: Schema.Struct({ route: WorkbenchRoute }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const route = h.props.route;
    switch (route._tag) {
      case "Dashboard":
      case "NotFound":
        return DashboardPage(h, { props: {} });
      case "Workflows":
        return WorkflowsPage(h, { props: filled(route.search) });
      case "WorkflowDetail":
        return WorkflowDetailPage(h, { key: route.params.runId, props: { ...filled(route.search), runId: route.params.runId } });
      case "LegacyRunDetail":
        return WorkflowDetailPage(h, { key: route.params.runId, props: { runId: route.params.runId } });
      case "Schedules":
        return SchedulesPage(h, { props: {} });
      case "Queue":
        return QueuePage(h, { props: filled(route.search) });
      case "Annotate":
        return ReviewQueuePage(h, { props: filled(route.search) });
      case "AnnotateRun":
        return ReviewQueuePage(h, { props: { ...filled(route.search), runId: route.params.runId } });
      case "Comparison":
        return ComparisonPage(h, { key: route.params.comparisonId, props: route.params });
      case "Annotations":
        return AnnotationsPage(h, { props: filled(route.search) });
      case "Benchmarks":
        return BenchmarksPage(h, { props: filled(route.search) });
      case "Bandits":
        return BanditsPage(h, { props: filled(route.search) });
      case "Events":
        return EventsPage(h, { props: filled(route.search) });
      case "Sessions":
        return SessionsPage(h, { props: filled(route.search) });
      case "Providers":
        return ProvidersPage(h, { props: {} });
      case "Audit":
        return AuditPage(h, { props: filled(route.search) });
    }
  },
});

const AppMsg = UiSchema.TaggedEnum({
  RouteChanged: { route: WorkbenchRoute },
  ToggleMobileDrawer: {},
  CloseMobileDrawer: {},
  ToggleSettingsMenu: {},
  Navigate: { route: WorkbenchRoute },
  SseConnected: {},
  SseEventReceived: { eventType: Schema.String },
});

export const App = Html.component({
  name: "FactorifyApp",
  props: Schema.Struct({ route: WorkbenchRoute }),
  model: Schema.Struct({
    route: WorkbenchRoute,
    mobileDrawerOpen: Schema.Boolean,
    settingsMenuOpen: Schema.Boolean,
    sseConnectedBefore: Schema.Boolean,
  }),
  message: AppMsg,
  queries: {
    approvals: { query: ApprovalsQuery, args: () => ({}) },
  },
}).make({
  init: ($) => ({
    route: $.props.route,
    mobileDrawerOpen: false,
    settingsMenuOpen: false,
    sseConnectedBefore: false,
  }),
  head: () => [
    Head.title("Factorify"),
    HtmlHead.htmlClass(["dark"]),
  ],
  subscriptions: ({ model }) => [
    Router.subscription(WorkbenchRoute, model.route, (route) => AppMsg.RouteChanged({ route })),
    Subscription.make("workbench/OnePlayer", makeOnePlayer()),
    Subscription.make(
      "workbench/SseEvents",
      makeSseStream().pipe(
        Stream.map((ev) => (ev._tag === "Connected" ? AppMsg.SseConnected() : AppMsg.SseEventReceived({ eventType: ev.eventType }))),
      ),
    ),
  ],
  update: ($, message) =>
    AppMsg.match(message, {
      RouteChanged: ({ route }) => $.evolve({ route, mobileDrawerOpen: false, settingsMenuOpen: false }),
      ToggleMobileDrawer: () => $.evolve({ mobileDrawerOpen: !$.model.mobileDrawerOpen }),
      CloseMobileDrawer: () => $.evolve({ mobileDrawerOpen: false }),
      ToggleSettingsMenu: () => $.evolve({ settingsMenuOpen: !$.model.settingsMenuOpen }),
      Navigate: ({ route }) => $.evolve({ mobileDrawerOpen: false, settingsMenuOpen: false }).run(navigatePush(route)),
      SseConnected: () => {
        const scope = refreshScopeOnStreamConnect($.model.sseConnectedBefore);
        const next = $.evolve({ sseConnectedBefore: true });
        return scope ? next.run(refresh(scope)) : next;
      },
      SseEventReceived: ({ eventType }) => $.run(refresh(refreshScopeForEvent(eventType))),
    }),
  view: (h, model) =>
    ToastProvider(h, {
      view: (toastProvider) =>
        h.div.class("min-h-screen bg-[#09090b] text-foreground").children(
          WorkbenchShell(h, {
            route: model.route,
            pendingApprovals: loadedOr(h.queries.approvals, []).length,
            mobileDrawerOpen: model.mobileDrawerOpen,
            settingsMenuOpen: model.settingsMenuOpen,
            onToggleMobileDrawer: AppMsg.ToggleMobileDrawer(),
            onCloseMobileDrawer: AppMsg.CloseMobileDrawer(),
            onToggleSettingsMenu: AppMsg.ToggleSettingsMenu(),
            onNavigate: (route) => AppMsg.Navigate({ route }),
            content: RouteContent(h, { props: { route: model.route } }),
          }),
          Toaster(h, toastProvider),
        ),
    }),
});
