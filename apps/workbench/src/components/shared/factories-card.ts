import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { workflowKey } from "@tx-agent-kit/sdk/protocol";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import { entryDrawing } from "@wb/components/workflows/entry-graph-view";
import { GraphCanvas } from "@wb/components/workflows/graph-canvas";
import { declaredStageIds } from "@wb/domain/dag-layout";
import type { FactoryRow } from "@wb/domain/types";
import { fmtDateTime } from "@wb/lib/format";
import { FactoryShapeQuery } from "@wb/queries";
import { navigatePush, WorkbenchRoute } from "@wb/routes";

const ShapeMsg = UiSchema.TaggedEnum({
  OpenRun: { runId: Schema.String },
  OpenEntry: { runId: Schema.String, name: Schema.String },
});

/** What a workflow does, as its factory's latest run shows it: code has no list of stages to draw. */
export const FactoryShape = Html.component({
  name: "FactoryShape",
  props: Schema.Struct({ factoryId: Schema.String }),
  model: Schema.Struct({}),
  message: ShapeMsg,
  queries: { shape: { query: FactoryShapeQuery, args: ({ props }) => ({ factoryId: props.factoryId }) } },
}).make({
  init: () => ({}),
  update: ($, message) =>
    ShapeMsg.match(message, {
      OpenRun: ({ runId }) => $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: {} }))),
      OpenEntry: ({ runId, name }) =>
        $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: { tab: "dag", stage: name } }))),
    }),
  view: (h) => {
    const { shape } = h.queries;
    const line = h.div.class("text-[11px] text-muted-foreground");
    if (shape._tag === "Failure") return line.children("Its latest run could not be loaded.");
    if (shape._tag !== "Success") return line.children("Loading its latest run...");
    const { latest } = shape.value;
    if (latest === null) return line.children("No runs yet. The first one will show its shape.");
    const { run, entries } = latest;
    return h.div.class("space-y-1.5").children(
      h.div.class("flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground").children(
        "Latest run",
        h.button
          .attr("type", "button")
          .class("font-mono text-sky-400 hover:underline truncate max-w-[260px]")
          .on("click", () => ShapeMsg.OpenRun({ runId: run.id }))
          .children(run.title || run.id),
        StatusBadge(h, run.status),
        fmtDateTime(run.created_at),
      ),
      entries.length === 0
        ? null
        : GraphCanvas(h, {
            drawing: entryDrawing(entries),
            zoomPct: 60,
            selectedId: null,
            onSelect: (name) => ShapeMsg.OpenEntry({ runId: run.id, name }),
          }),
    );
  },
});

/** Every factory, with the workflow or the stages that carry out its runs. */
export const FactoriesCard = <Msg>(h: Html.H<Msg>, opts: { readonly factories: ReadonlyArray<FactoryRow> }) =>
  Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
    CardHeader(h).children(CardTitle(h, { class: "text-sm" }).children(`Factories (${opts.factories.length})`)),
    CardContent(h, { class: "space-y-2" }).children(
      opts.factories.length === 0
        ? h.div.class("text-xs text-muted-foreground py-4 text-center").children("No factories yet")
        : opts.factories.map((factory) => {
            const { workflow_name: name, workflow_version: version } = factory;
            const workflow = name && version ? workflowKey({ name, version }) : null;
            return h.div
              .key(factory.id)
              .attrs({ "data-factory": factory.id })
              .class("rounded-lg border border-border/60 bg-zinc-900/50 px-3 py-2 space-y-2 text-xs")
              .children(
                h.div.class("flex flex-wrap items-center gap-2").children(
                  h.span.class("font-medium").children(factory.name),
                  h.span.class("font-mono text-[11px] text-muted-foreground").children(factory.id),
                  workflow === null
                    ? declaredStageIds(factory.stages_json).map((id) =>
                        Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).key(id).children(id),
                      )
                    : Badge(h, {
                        variant: "outline",
                        class: "font-mono text-[10px] bg-violet-500/15 text-violet-300 border-violet-500/35",
                      }).children(`workflow ${workflow}`),
                ),
                workflow === null ? null : FactoryShape(h, { key: factory.id, props: { factoryId: factory.id } }),
              );
          }),
    ),
  );
