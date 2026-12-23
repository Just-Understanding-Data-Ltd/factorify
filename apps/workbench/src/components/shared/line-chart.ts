/**
 * Lines over steps of time, with what they are compared with behind them, dimmer. The values of a step are told where the
 * pointer or the arrow keys are, and all of them in a table. It draws no frame of its own, and fits one of any width.
 */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import { fmtNumber } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { ChartLineIcon, Table2Icon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";
import { areApart, drawLine, heightOn, middleOf, onScale, scaleOf, stepAfterKey } from "./line-chart-scale";
import { ChartStep, Tick } from "./line-chart-time";

/** Who sees red and green alike can tell these two apart by how light they are. */
const COLOURS = { good: "#12b886", bad: "#e03131", plain: "#338ced" } as const;

const Line = Schema.Struct({
  name: Schema.String,
  /** `good` and `bad` are only for what went well and what did not. */
  colour: Schema.Literals(["good", "bad", "plain"]),
  /** A value for each step, or null where there is none. */
  values: Schema.Array(Schema.NullOr(Schema.Number)),
  compared: Schema.Array(Schema.NullOr(Schema.Number)),
});

export const LineChartProps = Schema.Struct({
  title: Schema.String,
  /** What the days are called, and those they are compared with: "Today" and "Yesterday". */
  range: Schema.String,
  compared: Schema.NullOr(Schema.String),
  steps: Schema.Array(ChartStep),
  ticks: Schema.Array(Tick),
  /** The step whose values may still change. */
  underWay: Schema.NullOr(Schema.Int),
  lines: Schema.Array(Line),
  /** What else is told of each step, and not drawn. */
  details: Schema.Array(Schema.Struct({ name: Schema.String, values: Schema.Array(Schema.NullOr(Schema.String)), compared: Schema.Array(Schema.NullOr(Schema.String)) })),
  /** A line across, or more than one, that the values are held against: "Pass mark 85". */
  mark: Schema.NullOr(Schema.Struct({ name: Schema.String, values: Schema.Array(Schema.Number) })),
  /** Where the scale begins and ends, or null for where the values do. */
  ends: Schema.Struct({ from: Schema.NullOr(Schema.Number), to: Schema.NullOr(Schema.Number) }),
  /** What to say in place of a line when the range has no value. */
  empty: Schema.NullOr(Schema.String),
});
export type LineChartProps = typeof LineChartProps.Type;

const Message = UiSchema.TaggedEnum({
  Pointed: { index: Schema.Int },
  Left: {},
  Switched: {},
});
type Msg = typeof Message.Type;

const NONE = "-";
const inWords = (value: number | null) => (value === null ? null : fmtNumber(value));

/** Everything that is told of the steps, one row for each thing. */
const rowsOf = ({ lines, details }: LineChartProps) => [
  ...lines.map(({ name, colour, values, compared }) => ({ name, colour: COLOURS[colour], values: values.map(inWords), compared: compared.map(inWords) })),
  ...details.map((detail) => ({ ...detail, colour: null })),
];

const spoken = (props: LineChartProps, index: number): string => {
  const step = props.steps[index];
  const values = (side: "values" | "compared") => rowsOf(props).flatMap((row) => (row[side][index] ? [`${row.name}: ${row[side][index]}`] : []));
  const own = [step?.title, step?.name].filter((words) => words).join(", ");
  return [own, ...values("values"), step?.compared, ...values("compared")].filter((words) => words).map((words) => `${words}.`).join(" ");
};

/** What a step is called. It may go on in another line after a comma, before it does so anywhere else. */
const inPieces = (h: Html.H<Msg>, words: string | null | undefined) =>
  words?.split(/(?<=,) /).flatMap((piece, order) => [order === 0 ? null : " ", h.span.key(piece).class("inline-block").children(piece)]);

const at = (percent: number): string => `${percent}%`;
const DIM = 0.42;
const label = "text-[11px] leading-4 text-muted-foreground tabular-nums";
/** Keeps words readable that stand over a line. */
const halo = "[text-shadow:0_0_2px_var(--background),0_0_3px_var(--background),0_0_4px_var(--background),0_0_6px_var(--background)]";
const stroke = { fill: "none", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "vector-effect": "non-scaling-stroke" } as const;

const legend = (h: Html.H<Msg>, { lines, compared }: LineChartProps) =>
  h.ul.class("flex flex-wrap items-center gap-x-4 gap-y-1").children(
    lines.map(({ name, colour }) =>
      h.li.key(name).class("flex items-center gap-1.5 text-xs text-muted-foreground").children(h.span.class("h-0.5 w-3.5 rounded-full").style({ backgroundColor: COLOURS[colour] }), name),
    ),
    compared &&
      h.li.key("compared").class("flex items-center gap-1.5 text-xs text-muted-foreground").children(
        h.span.class("flex h-0.5 w-3.5 overflow-hidden rounded-full").style({ opacity: String(DIM) }).children(lines.map(({ name, colour }) => h.span.key(name).class("flex-1").style({ backgroundColor: COLOURS[colour] }))),
        compared,
      ),
  );

/** The values of one step, beside the pointer, or over the chart where there is no room beside it. */
const tooltip = (h: Html.H<Msg>, props: LineChartProps, index: number) => {
  const step = props.steps[index];
  const { compared, mark, steps } = props;
  const value = "text-right tabular-nums";
  const day = "text-right text-[11px] leading-4 text-muted-foreground";
  return h.div
    .attrs({ "data-slot": "chart-tooltip", "data-side": index < steps.length / 2 ? "right" : "left" })
    .style({ "--at": at(middleOf(index, steps.length)) })
    .class(
      "pointer-events-none absolute inset-x-0 bottom-full z-20 mb-1 rounded-lg border border-border bg-popover px-2.5 py-2 text-xs shadow-[0_12px_32px_-12px_rgb(0_0_0/80%)]",
      "@lg/chart:inset-x-auto @lg/chart:top-0 @lg/chart:bottom-auto @lg/chart:mb-0 @lg/chart:w-64",
      "@lg/chart:data-[side=right]:left-[min(calc(var(--at)+0.75rem),calc(100%-16rem))] @lg/chart:data-[side=left]:right-[min(calc(100%-var(--at)+0.75rem),calc(100%-16rem))]",
    )
    .children(
      step?.title && h.p.class("pb-1.5 font-medium text-foreground").children(step.title),
      h.div.class(cn("grid gap-x-2.5 gap-y-1", compared === null ? "grid-cols-[1fr_auto]" : "grid-cols-[1fr_auto_auto]")).children(
        h.span,
        h.span.class(day).children(inPieces(h, step?.name)),
        compared === null ? null : h.span.class(day).children(inPieces(h, step?.compared)),
        rowsOf(props).flatMap(({ name, colour, values, compared: others }) => [
          h.span.key(`${name} name`).class("flex items-center gap-1.5 whitespace-nowrap text-muted-foreground").children(
            colour && h.span.class("h-0.5 w-2.5 shrink-0 rounded-full").style({ backgroundColor: colour }),
            name,
          ),
          h.span.key(`${name} value`).class(value, "font-medium text-foreground").children(values[index] ?? NONE),
          compared === null ? null : h.span.key(`${name} compared`).class(value, "text-muted-foreground").children(others[index] ?? NONE),
        ]),
      ),
      mark && h.p.class("pt-1.5 text-muted-foreground").children(mark.name),
    );
};

const chart = (h: Html.H<Msg>, props: LineChartProps, pointed: number | null) => {
  const { title, steps, ticks, underWay, mark, ends, empty } = props;
  const count = steps.length;
  // A line along the foot of the chart would say that there is something to see.
  const lines = props.lines.map((line) => (empty === null ? line : { ...line, values: [] }));
  const scale = scaleOf([...lines.flatMap(({ values, compared }) => [...values, ...compared]), ...(mark?.values ?? [])], ends);
  const drawn = lines.map(({ name, colour, values, compared }) => ({
    name,
    colour: COLOURS[colour],
    values,
    compared,
    now: drawLine(values, { scale, count, underWay }),
    before: drawLine(compared, { scale, count, underWay: null }),
  }));
  /** The first line goes over the others: where they meet, it is the one to see. */
  const painted = [...drawn].reverse();
  const lasts = drawn.flatMap(({ name, now }) => (now.last === null ? [] : [{ name, ...now.last }]));
  const marks = (mark?.values ?? []).map((value) => heightOn(scale, value));
  /** Where the keys begin: now, or at the last step of a range that is over. */
  const home = underWay ?? Math.max(steps.filter(({ name }) => name !== null).length - 1, 0);
  const index = pointed !== null && pointed < count ? pointed : null;

  const dot = (key: string, { x, y }: { readonly x: number; readonly y: number }, colour: string, look: string) =>
    h.span.key(key).class("pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full", look).style({ left: at(x), top: at(y), backgroundColor: colour });
  const ringed = "size-2 ring-2 ring-background";

  return h.div.children(
    h.div
      .class("relative ml-8 h-44 rounded-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 @lg/chart:h-52")
      .attrs({
        role: "slider",
        tabindex: "0",
        "aria-label": title,
        "aria-valuemin": "1",
        "aria-valuemax": String(count),
        "aria-valuenow": String((index ?? home) + 1),
        "aria-valuetext": empty ?? spoken(props, index ?? home),
      })
      .on("focus", () => (index === null ? Message.Pointed({ index: home }) : undefined))
      .on("blur", () => Message.Left())
      .on(
        "keydown",
        ({ key }) => {
          if (key === "Escape") return index === null ? undefined : Message.Left();
          const next = stepAfterKey(key, index ?? home, count);
          return next === null ? undefined : Message.Pointed({ index: index === null ? home : next });
        },
        { preventDefault: true },
      )
      .children(
        scale.ticks.map((tick, order) =>
          h.div.key(`tick ${tick}`).class("pointer-events-none absolute inset-x-0 border-t", order === 0 ? "border-foreground/18" : "border-foreground/7").style({ top: at(heightOn(scale, tick)) }).children(
            h.span.class(label, "absolute right-full mr-2 -translate-y-1/2").children(onScale(tick, scale.max)),
          ),
        ),
        h.svg.class("pointer-events-none absolute inset-0 size-full overflow-visible text-muted-foreground").attrs({ viewBox: "0 0 100 100", preserveAspectRatio: "none", "aria-hidden": "true" }).children(
          painted.map(({ name, colour, before }) => h.path.key(`${name} before`).attrs({ ...stroke, d: before.path, stroke: colour, "stroke-opacity": String(DIM) })),
          marks.map((y, order) => h.path.key(`mark ${order}`).attrs({ ...stroke, d: `M0 ${y}H100`, stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "butt", "stroke-dasharray": "6 4" })),
          painted.flatMap(({ name, colour, now }) => [
            h.path.key(name).attrs({ ...stroke, d: now.path, stroke: colour }),
            h.path.key(`${name} so far`).attrs({ ...stroke, d: now.open, stroke: colour, "stroke-dasharray": "0.1 5" }),
          ]),
        ),
        painted.flatMap(({ name, colour, now, before }) => [
          ...before.alone.map((point) => dot(`${name} before ${point.x}`, point, colour, "size-1.5 opacity-40")),
          ...now.alone.map((point) => dot(`${name} ${point.x}`, point, colour, ringed)),
          underWay === null || now.last === null ? null : dot(`${name} last`, now.last, colour, ringed),
        ]),
        mark && marks[0] !== undefined && h.span.class(label, halo, "pointer-events-none absolute right-0", Math.min(...marks) < 10 ? "pt-0.5" : "-translate-y-full pb-0.5").style({ top: at(Math.min(...marks)) }).children(mark.name),
        // A name goes where the steps to come are. One that has no room there goes to a second line, which is out of sight.
        underWay !== null && index === null && lines.length > 1 && areApart(lasts.map(({ y }) => y), 9)
          ? lasts.map(({ name, x, y }) =>
              h.div.key(`${name} name`).class(label, halo, "pointer-events-none absolute right-0 flex h-4 -translate-y-1/2 flex-wrap overflow-hidden").style({ left: `calc(${at(x)} + 0.625rem)`, top: at(y) }).children(
                h.span.class("h-4 w-px"),
                h.span.class("whitespace-nowrap").children(name),
              ),
            )
          : null,
        empty && h.div.class("pointer-events-none absolute inset-0 flex items-center justify-center").children(h.p.class("rounded-md bg-background/80 px-3 py-1.5 text-sm text-muted-foreground").children(empty)),
        index === null ? null : h.div.class("pointer-events-none absolute inset-y-0 w-px -translate-x-1/2 bg-foreground/35").style({ left: at(middleOf(index, count)) }),
        index === null
          ? null
          : painted.flatMap(({ name, colour, values, compared }) => {
              const point = (value: number | null | undefined) => (typeof value === "number" ? { x: middleOf(index, count), y: heightOn(scale, value) } : null);
              const [now, before] = [point(values[index]), point(compared[index])];
              return [before && dot(`${name} compared here`, before, colour, "size-1.5 opacity-60"), now && dot(`${name} here`, now, colour, ringed)];
            }),
        h.div
          .class("absolute inset-0 flex")
          .attr("data-slot", "chart-steps")
          .on("pointerleave", ({ pointerType }) => (pointerType === "touch" ? undefined : Message.Left()))
          .children(steps.map((_, step) => h.div.key(String(step)).class("flex-1").attr("data-step", String(step)).on("pointerenter", () => Message.Pointed({ index: step })))),
        index === null ? null : tooltip(h, props, index),
      ),
    h.div.class("relative ml-8 h-6").children(
      ticks.map(({ at: position, text, minor }) =>
        h.span
          .key(String(position))
          .class(cn(label, "absolute top-2 whitespace-nowrap", position === count ? "-translate-x-full" : "-translate-x-1/2", minor && "hidden @lg/chart:block"))
          .style({ left: at((position / count) * 100) })
          .children(text),
      ),
    ),
  );
};

/** As high as the chart, so that nothing moves when one takes the place of the other. */
const table = (h: Html.H<Msg>, props: LineChartProps) => {
  const { title, range, compared, steps, mark } = props;
  const rows = rowsOf(props);
  const hours = steps.some((step) => step.title !== null);
  const days = new Set(steps.map(({ name }) => name)).size > 1;
  const first = "border-l border-border/60";
  const name = "whitespace-normal *:whitespace-nowrap";
  const heads = (side: string) =>
    rows.map((row, order) => TableHead(h, { class: cn("px-2 text-right leading-4 whitespace-normal", order === 0 && first) }).key(`${side} ${row.name}`).children(row.name));
  const cells = (side: "values" | "compared", index: number) =>
    rows.map((row, order) =>
      TableCell(h, { class: cn("px-2 text-right tabular-nums", order === 0 && first, side === "compared" && "text-muted-foreground") }).key(`${side} ${row.name}`).children(row[side][index] ?? NONE),
    );
  return Table(h, { containerClass: "h-50 [scrollbar-color:var(--border)_transparent] [scrollbar-width:thin] lg:max-h-none @lg/chart:h-58", class: "sm:text-xs" }).children(
    h.caption.class("sr-only").children([title, mark?.name].filter((words) => words).map((words) => `${words}.`).join(" ")),
    TableHeader(h).children(
      compared === null
        ? null
        : TableRow(h).children(
            TableHead(h),
            TableHead(h, { class: cn("px-2", first) }).attr("colspan", String(rows.length)).children(range),
            TableHead(h, { class: cn("px-2", first) }).attr("colspan", String(rows.length + (hours ? 0 : 1))).children(compared),
          ),
      TableRow(h).children(
        TableHead(h),
        heads("values"),
        compared === null || hours ? null : TableHead(h, { class: first }),
        compared === null ? null : heads("compared"),
      ),
    ),
    TableBody(h).children(
      steps.map((step, index) =>
        TableRow(h).key(String(index)).children(
          TableCell(h, { class: cn("px-2", name) }).children(inPieces(h, [days || !hours ? step.name : null, step.title].filter((words) => words).join(", "))),
          cells("values", index),
          compared === null || hours ? null : TableCell(h, { class: cn("px-2 text-muted-foreground", name, first) }).children(inPieces(h, step.compared)),
          compared === null ? null : cells("compared", index),
        ),
      ),
    ),
  );
};

export const LineChart = Html.component({
  name: "LineChart",
  props: LineChartProps,
  model: Schema.Struct({ pointed: Schema.NullOr(Schema.Int), table: Schema.Boolean }),
  message: Message,
}).make({
  init: () => ({ pointed: null, table: false }),
  update: {
    Pointed: ($, { index }) => $.evolve({ pointed: index }),
    Left: ($) => $.evolve({ pointed: null }),
    Switched: ($) => $.evolve({ pointed: null, table: !$.model.table }),
  },
  view: (h, model) => {
    const { title, mark } = h.props;
    const other = model.table ? "Show as a chart" : "Show as a table";
    return h.section.class("@container/chart min-w-0 space-y-4").children(
      h.div.class("flex items-start justify-between gap-3").children(
        h.div.class("min-w-0 space-y-1.5").children(
          h.h2.class("text-sm font-semibold text-foreground").children(title),
          model.table ? h.p.class("min-h-4 text-xs text-muted-foreground").children(mark?.name) : legend(h, h.props),
        ),
        Button(h, { variant: "ghost", size: "icon-sm", class: "-mt-1 -mr-1 text-muted-foreground" })
          .attrs({ "aria-label": other, title: other })
          .on("click", () => Message.Switched())
          .children(Icon(h, model.table ? ChartLineIcon : Table2Icon)),
      ),
      model.table ? table(h, h.props) : chart(h, h.props, model.pointed),
    );
  },
});
