import { Schema, Stream } from "effect";
import { Command, Head, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { WorkbenchShell } from "@wb/components/shell/workbench-shell";
import { Toaster, ToastProvider } from "@wb/components/ui/sonner";
import { pickTableUrlProps } from "@wb/domain/table-url-state";
import { refreshScopeForEvent, refreshScopeOnStreamConnect } from "@wb/domain/live-events";
import { makeSseStream, type WorkbenchSseEvent } from "@wb/lib/sse-stream";
import { AnnotatePage } from "@wb/pages/annotate-page";
import { BanditsPage } from "@wb/pages/bandits-page";
import { BenchmarksPage } from "@wb/pages/benchmarks-page";
import { DashboardPage } from "@wb/pages/dashboard-page";
import { AuditPage, EventsPage, SessionsPage } from "@wb/pages/ops-pages";
import { ProvidersPage } from "@wb/pages/providers-page";
import { QueuePage } from "@wb/pages/queue-page";
import { SchedulesPage } from "@wb/pages/schedules-page";
import { WorkflowDetailPage } from "@wb/pages/workflow-detail-page";
import { WorkflowsPage } from "@wb/pages/workflows-page";
import { ApprovalsQuery, RefreshTagsCommand } from "@wb/queries";
import { navigatePush, WorkbenchRoute } from "@wb/routes";

const RouteContent = Html.component({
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
        return WorkflowsPage(h, {
          props: {
            ...pickTableUrlProps(route.search),
            ...(route.search.factory ? { factory: route.search.factory } : {}),
            ...(route.search.status ? { status: route.search.status } : {}),
            ...(route.search.rootsOnly ? { rootsOnly: route.search.rootsOnly } : {}),
          },
        });
      case "WorkflowDetail":
        return WorkflowDetailPage(h, {
          key: route.params.runId,
          props: {
            runId: route.params.runId,
            ...(route.search.tab ? { tab: route.search.tab } : {}),
            ...(route.search.stage ? { stage: route.search.stage } : {}),
            ...(route.search.session ? { session: route.search.session } : {}),
          },
        });
      case "LegacyRunDetail":
        return WorkflowDetailPage(h, {
          key: route.params.runId,
          props: { runId: route.params.runId },
        });
      case "Schedules":
        return SchedulesPage(h, { props: {} });
      case "Queue":
        return QueuePage(h, {
          props: {
            ...pickTableUrlProps(route.search),
            ...(route.search.bucket ? { bucket: route.search.bucket } : {}),
            ...(route.search.factory ? { factory: route.search.factory } : {}),
            ...(route.search.stage ? { stage: route.search.stage } : {}),
          },
        });
      case "Annotate":
        return AnnotatePage(h, {
          props: {
            ...pickTableUrlProps(route.search),
            ...(route.search.factory ? { factory: route.search.factory } : {}),
            ...(route.search.unannotatedOnly ? { unannotatedOnly: route.search.unannotatedOnly } : {}),
            ...(route.search.view ? { view: route.search.view } : {}),
          },
        });
      case "AnnotateRun":
        return AnnotatePage(h, {
          props: {
            ...pickTableUrlProps(route.search),
            runId: route.params.runId,
            ...(route.search.factory ? { factory: route.search.factory } : {}),
            ...(route.search.unannotatedOnly ? { unannotatedOnly: route.search.unannotatedOnly } : {}),
            ...(route.search.view ? { view: route.search.view } : {}),
          },
        });
      case "Benchmarks":
        return BenchmarksPage(h, { props: route.search.suiteId ? { suiteId: route.search.suiteId } : {} });
      case "Bandits":
        return BanditsPage(h, {
          props: {
            ...pickTableUrlProps(route.search),
            ...(route.search.factory ? { factory: route.search.factory } : {}),
          },
        });
      case "Events":
        return EventsPage(h, {
          props: {
            ...pickTableUrlProps(route.search),
            ...(route.search.type ? { type: route.search.type } : {}),
          },
        });
      case "Sessions":
        return SessionsPage(h, {
          props: {
            ...pickTableUrlProps(route.search),
            ...(route.search.runId ? { runId: route.search.runId } : {}),
          },
        });
      case "Providers":
        return ProvidersPage(h, { props: {} });
      case "Audit":
        return AuditPage(h, {
          props: {
            ...pickTableUrlProps(route.search),
          },
        });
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
  SseDisconnected: {},
  SseEventReceived: { eventType: Schema.String },
});

export const App = Html.component({
  name: "FactorifyApp",
  props: Schema.Struct({ route: WorkbenchRoute }),
  model: Schema.Struct({
    route: WorkbenchRoute,
    mobileDrawerOpen: Schema.Boolean,
    settingsMenuOpen: Schema.Boolean,
    sseConnected: Schema.Boolean,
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
    sseConnected: false,
    sseConnectedBefore: false,
  }),
  head: () => [
    Head.title("Factorify"),
    HtmlHead.htmlClass(["dark"]),
  ],
  subscriptions: ({ model }) => [
    Router.subscription(WorkbenchRoute, model.route, (route) => AppMsg.RouteChanged({ route })),
    Subscription.make(
      "workbench/SseEvents",
      makeSseStream().pipe(
        Stream.map((ev: WorkbenchSseEvent) => {
          if (ev._tag === "Connected") return AppMsg.SseConnected();
          if (ev._tag === "Disconnected") return AppMsg.SseDisconnected();
          return AppMsg.SseEventReceived({ eventType: ev.eventType });
        }),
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
        const next = $.evolve({ sseConnected: true, sseConnectedBefore: true });
        return scope ? next.run(RefreshTagsCommand.make({ scope }).pipe(Command.asNoop)) : next;
      },
      SseDisconnected: () => $.evolve({ sseConnected: false }),
      SseEventReceived: ({ eventType }) =>
        $.run(RefreshTagsCommand.make({ scope: refreshScopeForEvent(eventType) }).pipe(Command.asNoop)),
    }),
  view: (h, model) => {
    const pendingApprovals = h.queries.approvals._tag === "Success" ? h.queries.approvals.value.length : 0;

    return ToastProvider(h, {
      view: (toastProvider) =>
        h.div.class("min-h-screen bg-[#09090b] text-foreground").children(
          WorkbenchShell(h, {
            route: model.route,
            sseConnected: model.sseConnected,
            pendingApprovals,
            mobileDrawerOpen: model.mobileDrawerOpen,
            settingsMenuOpen: model.settingsMenuOpen,
            onToggleMobileDrawer: AppMsg.ToggleMobileDrawer(),
            onCloseMobileDrawer: AppMsg.CloseMobileDrawer(),
            onToggleSettingsMenu: AppMsg.ToggleSettingsMenu(),
            onNavigate: (route) => AppMsg.Navigate({ route }),
            content: RouteContent(h, { props: { route: model.route } }),
          }),
          Toaster(h, toastProvider, { closeButton: true }),
        ),
    });
  },
});
