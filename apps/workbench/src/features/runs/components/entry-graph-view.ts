import { RunEntrySchema } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { entryDrawing } from "@wb/components/shared/entry-drawing";
import { GraphCanvas, GraphZoom, ShowNode } from "@wb/components/shared/graph-canvas";
import { FoldingPanel } from "@wb/features/runs/components/folding-panel";
import { FoldGraphCommand, GraphFoldedQuery } from "@wb/features/runs/queries";
import { NullableString } from "@wb/lib/field-schemas";
import { loadedOr } from "@wb/lib/results";
import { currentEntries, entryKey } from "@wb/lib/run-entries";

const Message = UiSchema.TaggedEnum({
  ToggledFold: {},
  Zoomed: { pct: Schema.Number },
  Picked: { name: Schema.String },
  Marked: { name: Schema.String },
});

export const EntryGraphEvents = UiSchema.TaggedEnum({ Picked: { name: Schema.String } });

const Props = Schema.Struct({
  entries: Schema.Array(RunEntrySchema),
  /** The key of the entry that is selected in the list. */
  selected: NullableString,
});

/** The step to mark: none for an entry that the run forgot. */
const markedStep = ({ entries, selected }: typeof Props.Type) => currentEntries(entries).find((entry) => entryKey(entry) === selected)?.name;

/** The entries a run has made so far as a graph, over the list of them. */
export const EntryGraph = Html.component({
  name: "EntryGraph",
  props: Props,
  model: Schema.Struct({ zoomPct: Schema.Number }),
  message: Message,
  events: EntryGraphEvents,
  queries: { folded: { query: GraphFoldedQuery, args: () => ({}) } },
}).make({
  init: () => ({ zoomPct: 90 }),
  onPropsChange: (now, before) => {
    const name = markedStep(now);
    return name === undefined || now.selected === before.selected ? undefined : Message.Marked({ name });
  },
  update: {
    ToggledFold: ($) => $.run(FoldGraphCommand.make({ folded: !loadedOr($.queries.folded, false) })),
    Zoomed: ($, { pct }) => $.evolve({ zoomPct: pct }),
    Picked: ($, { name }) => $.emit(EntryGraphEvents.Picked({ name })),
    Marked: ($, { name }) => $.run(ShowNode.make({ id: name }).pipe(Command.asNoop)),
  },
  view: (h, { zoomPct }) => {
    const folded = loadedOr(h.queries.folded, false);
    return FoldingPanel(
      h,
      {
        name: "Graph",
        open: !folded,
        onToggle: Message.ToggledFold(),
        beside: [
          h.span.class("hidden text-xs text-muted-foreground sm:inline").children("Pick a step to open it in the list below."),
          h.div.class("ml-auto").children(GraphZoom(h, { zoomPct, onZoomChange: (pct) => Message.Zoomed({ pct }) })),
        ],
      },
      GraphCanvas(h, {
        name: "Steps of the run",
        class: "max-h-[30vh] overflow-y-auto rounded-none border-x-0 border-b-0",
        drawing: entryDrawing(currentEntries(h.props.entries)),
        zoomPct,
        selectedId: markedStep(h.props) ?? null,
        onSelect: (name) => Message.Picked({ name }),
      }),
    );
  },
});
