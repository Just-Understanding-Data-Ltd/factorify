import { Schema } from "effect";
import { Command, Route, Router } from "effect/ui";
import { optStr } from "@wb/lib/field-schemas";
import { filled, TABLE_URL_SEARCH_FIELDS, type TableChange } from "@wb/lib/table-url-state";

/** The list a reviewer goes through: `waiting` for a person, or `unjudged`. */
const reviewSearch = { factory: optStr, queue: optStr };

export const WorkbenchRoute = Route.union({
  Dashboard: Route.make("/"),
  Workflows: Route.make("/workflows", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      factory: optStr,
      status: optStr,
      rootsOnly: optStr,
    },
  }),
  WorkflowDetail: Route.make("/workflows/:runId", {
    params: { runId: Schema.String },
    search: {
      tab: optStr,
      stage: optStr,
      session: optStr,
    },
  }),
  LegacyRunDetail: Route.make("/runs/:runId", {
    params: { runId: Schema.String },
  }),
  Schedules: Route.make("/schedules"),
  Queue: Route.make("/queue", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      bucket: optStr,
      factory: optStr,
      stage: optStr,
    },
  }),
  Annotate: Route.make("/annotate", { search: reviewSearch }),
  /** With `entry`, for the review of that name only. */
  AnnotateRun: Route.make("/annotate/:runId", { params: { runId: Schema.String }, search: { ...reviewSearch, entry: optStr } }),
  Comparison: Route.make("/compare/:comparisonId", { params: { comparisonId: Schema.String } }),
  Annotations: Route.make("/annotations", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      factory: optStr,
      run: optStr,
      verdict: optStr,
      tag: optStr,
    },
  }),
  Benchmarks: Route.make("/benchmarks", { search: { suiteId: optStr } }),
  Bandits: Route.make("/bandits", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      factory: optStr,
    },
  }),
  Events: Route.make("/events", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      type: optStr,
    },
  }),
  Sessions: Route.make("/sessions", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      runId: optStr,
    },
  }),
  Approvals: Route.make("/settings/approvals"),
  Providers: Route.make("/settings/providers"),
  Audit: Route.make("/audit", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
    },
  }),
  NotFound: Route.make("/*"),
});

export type WorkbenchRouteValue = typeof WorkbenchRoute.Type;

export const navigatePush = (route: WorkbenchRouteValue) => Router.push(WorkbenchRoute, route).pipe(Command.asNoop);
export const navigateReplace = (route: WorkbenchRouteValue) => Router.replace(WorkbenchRoute, route).pipe(Command.asNoop);
export const openRun = (runId: string) => navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: {} }));
export const openComparisonPage = (comparisonId: string) => navigatePush(WorkbenchRoute.Comparison({ params: { comparisonId } }));
/** Opens the review of a run: the one named `entry`, or the one that has waited longest. */
export const reviewRun = (runId: string, entry?: string) => navigatePush(WorkbenchRoute.AnnotateRun({ params: { runId }, search: filled({ entry }) }));

/** Goes where a table's change leads. */
export const navigateTable = ({ how }: TableChange, route: WorkbenchRouteValue) => (how === "push" ? navigatePush : navigateReplace)(route);
