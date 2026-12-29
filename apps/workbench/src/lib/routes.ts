import { Schema } from "effect";
import { Command, Route, Router } from "effect/ui";
import type { Html } from "effect/ui/html";
import { RANGE_URL_SEARCH_FIELDS } from "@wb/lib/date-range";
import { optStr } from "@wb/lib/field-schemas";
import { filled, TABLE_URL_SEARCH_FIELDS, type TableChange } from "@wb/lib/table-url-state";

/** The list a reviewer goes through: `waiting` for a person, or `unjudged`. Its newest run comes first, or with `order` its `best`. */
const reviewSearch = { factory: optStr, workspace: optStr, queue: optStr, order: optStr };

export const WorkbenchRoute = Route.union({
  Dashboard: Route.make("/", { search: RANGE_URL_SEARCH_FIELDS }),
  Workflows: Route.make("/workflows", {
    search: {
      ...TABLE_URL_SEARCH_FIELDS,
      factory: optStr,
      workspace: optStr,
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
  Factory: Route.make("/factories/:factoryId", { params: { factoryId: Schema.String } }),
  Notifications: Route.make("/notifications"),
  Schedules: Route.make("/schedules"),
  Workspaces: Route.make("/workspaces"),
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
      arm: optStr,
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
  Providers: Route.make("/settings/providers", { search: { provider: optStr } }),
  /** With `workspace`, those that are told of its runs: "*" for the ones that are told of every run and no others. */
  OutboundWebhooks: Route.make("/settings/outbound-webhooks", { search: { workspace: optStr } }),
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

export const factoryPage = (factoryId: string) => WorkbenchRoute.Factory({ params: { factoryId } });
/** The page of a run, open at one of its steps if one is named. */
export const runPage = (runId: string, stage?: string) => WorkbenchRoute.WorkflowDetail({ params: { runId }, search: filled({ stage }) });
/** The review of a run: the one named `entry`, or the one that has waited longest. */
const reviewPage = (runId: string, entry?: string) => WorkbenchRoute.AnnotateRun({ params: { runId }, search: filled({ entry }) });
export const openRun = (runId: string) => navigatePush(runPage(runId));
export const reviewRun = (runId: string, entry?: string) => navigatePush(reviewPage(runId, entry));
export const openComparisonPage = (comparisonId: string) => navigatePush(WorkbenchRoute.Comparison({ params: { comparisonId } }));
interface ConversationPlace {
  readonly runId: string;
  readonly stageId: string | null;
  readonly sessionId: string;
}
/** The page of a run, with one of its conversations open over it. */
export const conversationPage = ({ runId, stageId, sessionId }: ConversationPlace) =>
  WorkbenchRoute.WorkflowDetail({ params: { runId }, search: filled({ stage: stageId, session: sessionId }) });
export const openConversation = (place: ConversationPlace) => navigatePush(conversationPage(place));
/** Where a link to a conversation leads. */
export const conversationHref = (place: ConversationPlace): string => WorkbenchRoute.print(conversationPage(place));
/** Where a link to a run leads. */
export const runHref = (runId: string): string => WorkbenchRoute.print(runPage(runId));
/** Where a link to the review of a run leads. */
export const reviewHref = (runId: string, entry?: string): string => WorkbenchRoute.print(reviewPage(runId, entry));

/** What a plain click does. Any other is left to the browser, which opens a link in a new tab or window for it. */
export const plainClick =
  <Msg>(message: Msg) =>
  ({ alt, button, ctrl, meta, shift }: Html.PointerPayload): Msg | undefined =>
    button !== 0 || alt || ctrl || meta || shift ? undefined : message;

/** Goes where a table's change leads. */
export const navigateTable = ({ how }: TableChange, route: WorkbenchRouteValue) => (how === "push" ? navigatePush : navigateReplace)(route);
