import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { workflowKey } from "@factorify/sdk/protocol";
import { entryDrawing } from "@wb/components/shared/entry-drawing";
import { GraphCanvas } from "@wb/components/shared/graph-canvas";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { FromNow } from "@wb/components/shared/when";
import { PageLink } from "@wb/components/shared/page-link";
import { Section } from "@wb/components/shared/section";
import { FactoryShapeQuery } from "@wb/features/dashboard/queries";
import { Icon } from "@wb/lib/icon";
import { ChevronDownIcon } from "@wb/lib/icons";
import { factoryPage, navigatePush, WorkbenchRoute, type WorkbenchRouteValue } from "@wb/lib/routes";
import type { FactoryRow } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const ShapeMsg = UiSchema.TaggedEnum({ WentTo: { route: WorkbenchRoute } });
const runPage = (runId: string, stage?: string) => WorkbenchRoute.WorkflowDetail({ params: { runId }, search: stage === undefined ? {} : { stage } });

/** What a workflow does, as its factory's latest run shows it: code has no list of steps to draw. */
export const FactoryShape = Html.component({
  name: "FactoryShape",
  props: Schema.Struct({ factoryId: Schema.String, now: Schema.NullOr(Schema.Number) }),
  model: Schema.Struct({}),
  message: ShapeMsg,
  queries: { shape: { query: FactoryShapeQuery, args: ({ props }) => ({ factoryId: props.factoryId }) } },
}).make({
  init: () => ({}),
  update: { WentTo: ($, { route }) => $.run(navigatePush(route)) },
  view: (h) => {
    const { shape } = h.queries;
    const line = h.p.class("text-xs text-muted-foreground");
    if (shape._tag === "Failure") return line.children("Its latest run could not be loaded.");
    if (shape._tag !== "Success") return line.children("Loading its latest run...");
    const { latest } = shape.value;
    if (latest === null) return line.children("No run of its workflow yet. The first one will show its steps.");
    const { run, entries } = latest;
    return h.div.class("space-y-2").children(
      h.div.class("flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground").children(
        PageLink(h, runPage(run.id), (route) => ShapeMsg.WentTo({ route })).class("min-w-0 break-words text-foreground").children(run.title || run.id),
        StatusBadge(h, run.status),
        FromNow(h, run.created_at, h.props.now),
      ),
      entries.length === 0 ? null : GraphCanvas(h, { drawing: entryDrawing(entries), zoomPct: 85, selectedId: null, onSelect: (name) => ShapeMsg.WentTo({ route: runPage(run.id, name) }) }),
    );
  },
});

/** Every factory with the workflow that makes its runs, and of one at a time what that workflow does. */
export const FactoriesSection = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly factories: ReadonlyArray<FactoryRow>;
    readonly now: number | null;
    /** The one whose latest run is shown. */
    readonly opened: string | null;
    readonly onOpen: (factoryId: string | null) => Msg;
    readonly onGo: (route: WorkbenchRouteValue) => Msg;
  },
) =>
  opts.factories.length === 0
    ? null
    : Section(
        h,
        { title: "Factories" },
        ...opts.factories.map(({ id, name, stopped, workflow_name, workflow_version: version }) => {
          const workflow = workflow_name && version ? workflowKey({ name: workflow_name, version }) : null;
          const isOpen = opts.opened === id;
          return h.div.key(id).children(
            h.div.class("flex w-full items-center gap-4 px-3 py-3 sm:px-4").children(
              h.div.class("flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5").children(
                PageLink(h, factoryPage(id), opts.onGo).class("min-w-0 text-sm font-medium text-foreground").children(name),
                workflow === null
                  ? h.span.class("text-xs text-amber-200").children("No workflow, so it can take no runs")
                  : h.span.class("font-mono text-xs break-all text-muted-foreground").children(workflow),
                stopped ? StatusBadge(h, "stopped") : null,
              ),
              workflow === null
                ? null
                : h.button
                    .attrs({ type: "button", "aria-expanded": isOpen ? "true" : "false", "aria-label": `Latest run of ${name}` })
                    .class("flex shrink-0 items-center gap-1 rounded-sm text-xs text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring")
                    .on("click", () => opts.onOpen(isOpen ? null : id))
                    .children("Latest run", Icon(h, ChevronDownIcon, { class: cn("size-3.5 transition-transform", isOpen && "rotate-180") })),
            ),
            isOpen ? h.div.class("px-3 pb-3 sm:px-4").children(FactoryShape(h, { props: { factoryId: id, now: opts.now } })) : null,
          );
        }),
      );
