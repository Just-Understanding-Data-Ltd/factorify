import { waitsForYou } from "@factorify/application/control-plane/schemas";
import { Schema, Stream } from "effect";
import { Command, Head, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlHead, HtmlSubscription } from "effect/ui/html";
import { WorkbenchShell } from "@wb/app/workbench-shell";
import { Toaster, ToastProvider } from "@wb/components/ui/sonner";
import { untilAnswered } from "@wb/lib/field-schemas";
import { filled } from "@wb/lib/table-url-state";
import { refreshScopeOnStreamConnect, withScope } from "@wb/app/live-events";
import { makeOnePlayer } from "@wb/app/one-player";
import { makeSseStream } from "@wb/app/sse-stream";
import { AnnotationsPage } from "@wb/features/review/annotations-page";
import { ApprovalsPage } from "@wb/features/review/approvals-page";
import { BanditsPage } from "@wb/features/bandits/bandits-page";
import { BenchmarksPage } from "@wb/features/benchmarks/benchmarks-page";
import { ComparisonPage } from "@wb/features/review/comparison-page";
import { DashboardPage } from "@wb/features/dashboard/dashboard-page";
import { FactoryPage } from "@wb/features/factories/factory-page";
import { NotificationsPage } from "@wb/features/notifications/notifications-page";
import { NotificationsQuery } from "@wb/features/notifications/queries";
import { AuditPage, EventsPage, SessionsPage } from "@wb/features/ops/ops-pages";
import { OutboundWebhooksPage } from "@wb/features/outbound-webhooks/outbound-webhooks-page";
import { ProvidersPage } from "@wb/features/providers/providers-page";
import { QueuePage } from "@wb/features/queues/queue-page";
import { ReviewQueuePage } from "@wb/features/review/review-queue-page";
import { SchedulesPage } from "@wb/features/schedules/schedules-page";
import { WorkflowDetailPage } from "@wb/features/runs/workflow-detail-page";
import { WorkflowsPage } from "@wb/features/runs/workflows-page";
import { WorkspacesPage } from "@wb/features/workspaces/workspaces-page";
import { ApprovalsQuery } from "@wb/features/review/queries";
import { refresh, RefreshTagsCommand } from "@wb/lib/queries";
import { lastLoaded } from "@wb/lib/results";
import { RefreshScope } from "@wb/lib/tags";
import { navigatePush, WorkbenchRoute } from "@wb/lib/routes";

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
        return DashboardPage(h, { props: filled(route.search) });
      case "NotFound":
        return DashboardPage(h, { props: {} });
      case "Workflows":
        return WorkflowsPage(h, { props: filled(route.search) });
      case "WorkflowDetail":
        return WorkflowDetailPage(h, { key: route.params.runId, props: { ...filled(route.search), runId: route.params.runId } });
      case "LegacyRunDetail":
        return WorkflowDetailPage(h, { key: route.params.runId, props: { runId: route.params.runId } });
      case "Factory":
        return FactoryPage(h, { key: route.params.factoryId, props: route.params });
      case "Notifications":
        return NotificationsPage(h, { props: {} });
      case "Schedules":
        return SchedulesPage(h, { props: {} });
      case "Workspaces":
        return WorkspacesPage(h, { props: {} });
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
      case "Approvals":
        return ApprovalsPage(h, { props: {} });
      case "Providers":
        return ProvidersPage(h, { props: filled(route.search) });
      case "OutboundWebhooks":
        return OutboundWebhooksPage(h, { props: filled(route.search) });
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
  VisibilityChanged: { visible: Schema.Boolean },
  SseConnected: {},
  SseLost: {},
  Stale: { scope: RefreshScope },
  Refreshed: {},
});

/** Reads again what went stale, and says so once that was answered, or never will be. */
const readAgain = (scope: RefreshScope) => RefreshTagsCommand.make({ scope }).pipe(Command.map(() => AppMsg.Refreshed()), Command.afterRefetch("1 minute"));

export const App = Html.component({
  name: "FactorifyApp",
  props: Schema.Struct({ route: WorkbenchRoute }),
  model: Schema.Struct({
    route: WorkbenchRoute,
    mobileDrawerOpen: Schema.Boolean,
    settingsMenuOpen: Schema.Boolean,
    visible: Schema.Boolean,
    sseConnectedBefore: Schema.Boolean,
    /** How many times in a row the connection for events broke or could not be made. */
    sseLosses: Schema.Int,
    /** What went stale since the refresh that is under way began, or null when there is none. */
    staleSince: untilAnswered(Schema.NullOr(Schema.Array(RefreshScope)), null),
  }),
  message: AppMsg,
  queries: {
    approvals: { query: ApprovalsQuery, args: () => ({}) },
    notifications: { query: NotificationsQuery, args: () => ({}) },
  },
}).make({
  init: ($) => ({
    route: $.props.route,
    mobileDrawerOpen: false,
    settingsMenuOpen: false,
    visible: true,
    sseConnectedBefore: false,
    sseLosses: 0,
    staleSince: null,
  }),
  head: () => [
    Head.title("Factorify"),
    HtmlHead.htmlClass(["dark"]),
  ],
  subscriptions: ({ model }) => [
    Router.subscription(WorkbenchRoute, model.route, (route) => AppMsg.RouteChanged({ route })),
    Subscription.make("workbench/OnePlayer", makeOnePlayer()),
    HtmlSubscription.onVisibility((visible) => AppMsg.VisibilityChanged({ visible })),
    // A browser lets all its tabs together hold six connections to one address, and this takes one of them for good.
    // With one for each tab that is out of sight, the seventh tab would never load.
    ...(model.visible
      ? [
          Subscription.make(
            "workbench/SseEvents",
            makeSseStream().pipe(
              Stream.map((ev) => (ev._tag === "Connected" ? AppMsg.SseConnected() : ev._tag === "Lost" ? AppMsg.SseLost() : AppMsg.Stale({ scope: ev.scope }))),
            ),
          ),
        ]
      : []),
  ],
  update: ($, message) =>
    AppMsg.match(message, {
      RouteChanged: ({ route }) => $.evolve({ route, mobileDrawerOpen: false, settingsMenuOpen: false }),
      ToggleMobileDrawer: () => $.evolve({ mobileDrawerOpen: !$.model.mobileDrawerOpen }),
      CloseMobileDrawer: () => $.evolve({ mobileDrawerOpen: false }),
      ToggleSettingsMenu: () => $.evolve({ settingsMenuOpen: !$.model.settingsMenuOpen }),
      Navigate: ({ route }) => $.evolve({ mobileDrawerOpen: false, settingsMenuOpen: false }).run(navigatePush(route)),
      VisibilityChanged: ({ visible }) => $.evolve({ visible }),
      SseConnected: () => {
        const scope = refreshScopeOnStreamConnect($.model.sseConnectedBefore);
        const next = $.evolve({ sseConnectedBefore: true, sseLosses: 0 });
        return scope ? next.run(refresh(scope)) : next;
      },
      SseLost: () => $.evolve({ sseLosses: (losses) => losses + 1 }),
      // A refresh breaks off the reads that are under way, so with one after another a slow read would never be answered.
      Stale: ({ scope }) => {
        const { staleSince } = $.model;
        return staleSince === null ? $.evolve({ staleSince: [] }).run(readAgain(scope)) : $.evolve({ staleSince: withScope(staleSince, scope) });
      },
      Refreshed: () => {
        const [next, ...staleSince] = $.model.staleSince ?? [];
        return next === undefined ? $.evolve({ staleSince: null }) : $.evolve({ staleSince }).run(readAgain(next));
      },
    }),
  view: (h, model) =>
    ToastProvider(h, {
      view: (toastProvider) =>
        h.div.class("min-h-screen bg-[#09090b] text-foreground").children(
          WorkbenchShell(h, {
            route: model.route,
            waiting: { Queue: (lastLoaded(h.queries.approvals) ?? []).length, Notifications: (lastLoaded(h.queries.notifications) ?? []).filter(waitsForYou).length },
            // One that breaks is made again a few seconds later, and nobody needs to hear of that.
            isCutOff: model.sseLosses > 1,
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
