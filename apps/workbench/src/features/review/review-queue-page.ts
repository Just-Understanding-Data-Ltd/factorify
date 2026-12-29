import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { RunReview } from "@wb/features/review/components/run-review";
import { QueryView } from "@wb/components/shared/query-view";
import { ChoiceFilter, FactoryFilter, WorkspaceFilter } from "@wb/components/shared/factory-filter";
import { PageTitle } from "@wb/components/shared/page-title";
import { Button } from "@wb/components/ui/button";
import { optStr } from "@wb/lib/field-schemas";
import { Icon } from "@wb/lib/icon";
import { Settings2Icon } from "@wb/lib/icons";
import { filled } from "@wb/lib/table-url-state";
import type { RunsPageData } from "@wb/lib/types";
import { RunsListQuery } from "@wb/features/runs/queries";
import { FactoriesQuery, refresh, WorkspacesQuery } from "@wb/lib/queries";
import { lastLoaded, loadedOr } from "@wb/lib/results";
import { navigatePush, navigateReplace, WorkbenchRoute } from "@wb/lib/routes";

/** The two lists a reviewer goes through. */
const QUEUES = {
  waiting: { label: "Waiting for you", bucket: "human-approval", empty: "Nothing waits for you", about: "Runs that go on once you have judged them." },
  unjudged: { label: "Finished", bucket: "unjudged", empty: "Every finished run has been judged", about: "Results that nobody has judged yet. What you say counts for the arm that made them." },
} as const;
const QueueName = Schema.Literals(["waiting", "unjudged"]);
type QueueName = typeof QueueName.Type;

/** What can come first, but for the newest run. */
const ORDERS = [{ value: "best", label: "Best score first" }];

const queueOf = ({ queue }: { readonly queue?: string | undefined }): QueueName => (queue === "unjudged" ? "unjudged" : "waiting");

const Message = UiSchema.TaggedEnum({
  /** One of the lists has been read, or is opened anew. */
  Listed: {},
  PickedQueue: { queue: QueueName },
  PickedFactory: { factory: Schema.String },
  PickedWorkspace: { workspace: Schema.String },
  PickedOrder: { order: Schema.String },
  WentOn: { runId: Schema.String },
  OpenedApprovals: {},
  Retried: {},
});

const props = Schema.Struct({
  runId: optStr,
  /** The one review of the run that is asked for, by its name. */
  entry: optStr,
  factory: optStr,
  /** Only the runs of this workspace are gone through. */
  workspace: optStr,
  queue: optStr,
  order: optStr,
});

/** What the address keeps while the reviewer goes through a list. */
const listAddress = ({ factory, order, queue, workspace }: typeof props.Type) => filled({ factory, workspace, order, queue });

const idsOf = (list: Pick<RunsPageData, "runs"> | null): ReadonlyArray<string> => list?.runs.map(({ id }) => id) ?? [];

/**
 * Where a run stands in the list, and the others from there on. The last is followed by the first. `before` is the list
 * as it was when it last held this run, whose place it has left once something was decided about it.
 */
const placeOf = (runId: string, list: Pick<RunsPageData, "runs" | "totalCount"> | null, before: ReadonlyArray<string>) => {
  const ids = idsOf(list);
  const totalCount = list?.totalCount ?? 0;
  const at = ids.indexOf(runId);
  if (at >= 0) return { place: `${at + 1} of ${totalCount}`, others: [...ids.slice(at + 1), ...ids.slice(0, at)] };
  const passed = new Set(before.slice(0, Math.max(before.indexOf(runId), 0)));
  const after = new Set(before.slice(passed.size));
  const [next, added, last] = [ids.filter((id) => after.has(id)), ids.filter((id) => !passed.has(id) && !after.has(id)), ids.filter((id) => passed.has(id))];
  return { place: totalCount === 0 ? "" : `${totalCount} to review`, others: [...next, ...added, ...last] };
};

/** The runs of a list; of the one that is not looked at, only how many there are. */
const listOf = (name: QueueName) => ({
  query: RunsListQuery,
  args: ({ props: { factory, order, queue, workspace } }: { readonly props: typeof props.Type }) => ({
    bucket: QUEUES[name].bucket,
    ...(factory ? { factoryId: factory } : {}),
    ...(workspace ? { workspaceId: workspace } : {}),
    ...filled({ order }),
    limit: queueOf({ queue }) === name ? 100 : 1,
  }),
  // The runs of another factory or workspace are not the ones to show while those asked for load.
  dropPrevious: true as const,
  onChange: (result: { readonly _tag: string; readonly waiting: boolean }) => (result._tag === "Success" && !result.waiting ? Message.Listed() : undefined),
});

export const ReviewQueuePage = Html.component({
  name: "ReviewQueuePage",
  props,
  model: Schema.Struct({
    /** The list as it was when it last held the run that is looked at. */
    before: Schema.Array(Schema.String),
  }),
  message: Message,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    workspaces: { query: WorkspacesQuery, args: () => ({}) },
    waiting: listOf("waiting"),
    unjudged: listOf("unjudged"),
  },
}).make({
  init: () => ({ before: [] }),
  // Another list says itself when it is there; what is loaded now is still the old one.
  onPropsChange: (now, before) =>
    now.factory === before.factory && now.workspace === before.workspace && now.order === before.order && queueOf(now) === queueOf(before) ? Message.Listed() : undefined,
  head: () => [Head.title("Review · Factorify")],
  update: {
    // The run stays put from then on: one that joins the list later does not take its place under the reviewer's hands.
    Listed: ($) => {
      const { queue, runId } = $.props;
      const list = lastLoaded($.queries[queueOf($.props)]);
      if (runId !== undefined) {
        const ids = idsOf(list);
        return ids.includes(runId) ? $.evolve({ before: ids }) : $.model;
      }
      const first = list?.runs[0];
      if (first) return $.run(navigateReplace(WorkbenchRoute.AnnotateRun({ params: { runId: first.id }, search: listAddress($.props) })));
      // Whoever only came to review is shown what has finished when nothing waits.
      const goesOn = queue === undefined && lastLoaded($.queries.waiting)?.totalCount === 0 && (lastLoaded($.queries.unjudged)?.totalCount ?? 0) > 0;
      return goesOn ? $.run(navigateReplace(WorkbenchRoute.Annotate({ search: listAddress({ ...$.props, queue: "unjudged" }) }))) : $.model;
    },
    PickedQueue: ($, { queue }) => $.run(navigatePush(WorkbenchRoute.Annotate({ search: listAddress({ ...$.props, queue }) }))),
    PickedFactory: ($, { factory }) => $.run(navigatePush(WorkbenchRoute.Annotate({ search: listAddress({ ...$.props, factory }) }))),
    PickedWorkspace: ($, { workspace }) => $.run(navigatePush(WorkbenchRoute.Annotate({ search: listAddress({ ...$.props, workspace }) }))),
    PickedOrder: ($, { order }) => $.run(navigatePush(WorkbenchRoute.Annotate({ search: listAddress({ ...$.props, order }) }))),
    WentOn: ($, { runId }) => $.run(navigatePush(WorkbenchRoute.AnnotateRun({ params: { runId }, search: listAddress($.props) }))),
    OpenedApprovals: ($) => $.run(navigatePush(WorkbenchRoute.Approvals())),
    Retried: ($) => $.run(refresh("queue")),
  },
  view: (h, { before }) => {
    const queue = queueOf(h.props);
    const other: QueueName = queue === "waiting" ? "unjudged" : "waiting";
    const list = lastLoaded(h.queries[queue]);
    const { entry } = h.props;
    const runId = h.props.runId ?? list?.runs[0]?.id;
    const countOf = (name: QueueName) => lastLoaded(h.queries[name])?.totalCount;

    return h.div.class("space-y-4").children(
      h.div.class("flex flex-wrap items-end justify-between gap-2").children(
        PageTitle(h, { title: "Review", text: QUEUES[queue].about }),
        h.div.class("flex flex-wrap items-center gap-2").children(
          h.div.class("flex items-center gap-1.5").attrs({ role: "group", "aria-label": "Runs to review" }).children(
            QueueName.literals.map((name) =>
              Button(h, { variant: name === queue ? "default" : "outline", size: "xs" })
                .key(name)
                .attr("aria-pressed", `${name === queue}`)
                .on("click", Message.PickedQueue({ queue: name }))
                .children(`${QUEUES[name].label}${countOf(name) === undefined ? "" : ` (${countOf(name)})`}`),
            ),
          ),
          FactoryFilter(h, loadedOr(h.queries.factories, []), h.props.factory, ({ value }) => Message.PickedFactory({ factory: value })),
          WorkspaceFilter(h, loadedOr(h.queries.workspaces, []), h.props.workspace, ({ value }) => Message.PickedWorkspace({ workspace: value })),
          ChoiceFilter(h, { label: "Order", all: "Newest first", choices: ORDERS, value: h.props.order, onChange: ({ value }) => Message.PickedOrder({ order: value }), class: "w-40" }),
          Button(h, { variant: "ghost", size: "xs" }).on("click", Message.OpenedApprovals()).children(Icon(h, Settings2Icon), "When runs wait"),
        ),
      ),
      runId === undefined
        ? QueryView(h, h.queries[queue], {
            errorTitle: "The runs to review can't be read",
            onRetry: Message.Retried(),
            render: () =>
              h.div.class("space-y-3 rounded-xl border border-border/60 py-10 text-center text-sm").children(
                h.p.class("font-medium").children(QUEUES[queue].empty),
                (countOf(other) ?? 0) > 0 && Button(h, { variant: "outline", size: "sm" }).on("click", Message.PickedQueue({ queue: other })).children(`${QUEUES[other].label} (${countOf(other)})`),
              ),
          })
        : RunReview(h, {
            key: entry === undefined ? runId : `${runId} ${entry}`,
            props: { runId, ...filled({ entry }), ...placeOf(runId, list, before) },
            onEmit: { WentOn: ({ runId: next }) => Message.WentOn({ runId: next }) },
          }),
    );
  },
});
