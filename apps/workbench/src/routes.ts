import { Schema } from "effect";
import { Command, Route, Router } from "effect/ui";
import { TABLE_URL_SEARCH_FIELDS } from "@wb/domain/table-url-state";

const optString = Schema.optional(Schema.String);

export const WorkbenchRoute = Route.union({
  Dashboard: Route.make("/"),
  Workflows: Route.make("/workflows", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      factory: optString,
      status: optString,
      rootsOnly: optString,
    },
  }),
  WorkflowDetail: Route.make("/workflows/:runId", {
    params: { runId: Schema.String },
    search: {
      tab: optString,
      stage: optString,
      session: optString,
    },
  }),
  LegacyRunDetail: Route.make("/runs/:runId", {
    params: { runId: Schema.String },
  }),
  Schedules: Route.make("/schedules"),
  Queue: Route.make("/queue", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      bucket: optString,
      factory: optString,
      stage: optString,
    },
  }),
  Annotate: Route.make("/annotate", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      factory: optString,
      unannotatedOnly: optString,
      view: optString,
    },
  }),
  AnnotateRun: Route.make("/annotate/:runId", {
    params: { runId: Schema.String },
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      factory: optString,
      unannotatedOnly: optString,
      view: optString,
    },
  }),
  Benchmarks: Route.make("/benchmarks", { search: { suiteId: optString } }),
  Bandits: Route.make("/bandits", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      factory: optString,
    },
  }),
  Events: Route.make("/events", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      type: optString,
    },
  }),
  Sessions: Route.make("/sessions", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      runId: optString,
    },
  }),
  Providers: Route.make("/settings/providers"),
  Audit: Route.make("/audit", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
    },
  }),
  NotFound: Route.make("/*"),
});

export type WorkbenchRouteValue = typeof WorkbenchRoute.Type;
export const WorkbenchNav = Router.navigable(WorkbenchRoute);

const navCommand = (route: WorkbenchRouteValue, mode: "push" | "replace") => {
  switch (route._tag) {
    case "Dashboard":
    case "NotFound":
      return WorkbenchNav.Dashboard[mode]().pipe(Command.asNoop);
    case "Workflows":
      return WorkbenchNav.Workflows[mode]({ search: route.search }).pipe(Command.asNoop);
    case "WorkflowDetail":
      return WorkbenchNav.WorkflowDetail[mode]({ params: route.params, search: route.search }).pipe(Command.asNoop);
    case "LegacyRunDetail":
      return WorkbenchNav.WorkflowDetail[mode]({ params: route.params, search: {} }).pipe(Command.asNoop);
    case "Schedules":
      return WorkbenchNav.Schedules[mode]().pipe(Command.asNoop);
    case "Queue":
      return WorkbenchNav.Queue[mode]({ search: route.search }).pipe(Command.asNoop);
    case "Annotate":
      return WorkbenchNav.Annotate[mode]({ search: route.search }).pipe(Command.asNoop);
    case "AnnotateRun":
      return WorkbenchNav.AnnotateRun[mode]({ params: route.params, search: route.search }).pipe(Command.asNoop);
    case "Benchmarks":
      return WorkbenchNav.Benchmarks[mode]({ search: route.search }).pipe(Command.asNoop);
    case "Bandits":
      return WorkbenchNav.Bandits[mode]({ search: route.search }).pipe(Command.asNoop);
    case "Events":
      return WorkbenchNav.Events[mode]({ search: route.search }).pipe(Command.asNoop);
    case "Sessions":
      return WorkbenchNav.Sessions[mode]({ search: route.search }).pipe(Command.asNoop);
    case "Providers":
      return WorkbenchNav.Providers[mode]().pipe(Command.asNoop);
    case "Audit":
      return WorkbenchNav.Audit[mode]({ search: route.search }).pipe(Command.asNoop);
  }
};

export const navigatePush = (route: WorkbenchRouteValue) => navCommand(route, "push");
export const navigateReplace = (route: WorkbenchRouteValue) => navCommand(route, "replace");
