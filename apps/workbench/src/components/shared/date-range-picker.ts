/**
 * Which days a page shows, and what they are compared with: a button that says them in words, an arrow on each side that
 * goes one range back or forward, and a panel with the usual ranges and a calendar. The page keeps the range.
 */
import { DateTime, Schema } from "effect";
import { Command, UiSchema, type View } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";
import { Button as PlainButton, DateField, Popover, RangeCalendar, ToggleGroup } from "effect/ui/kit";
import { counted, countDays, moveDay } from "@factorify/application/control-plane/schemas";
import { Button } from "@wb/components/ui/button";
import { inputClass } from "@wb/components/ui/input";
import { Switch } from "@wb/components/ui/switch";
import {
  comparedDays,
  DateRange,
  daysInWords,
  EARLIEST_DAY,
  lastDayShown,
  rangeAfter,
  rangeBefore,
  rangeInWords,
  USUAL_RANGES,
  usualRange,
  withDay,
} from "@wb/lib/date-range";
import { Icon } from "@wb/lib/icon";
import { CalendarDaysIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const End = Schema.Literals(["from", "to"]);

const Message = UiSchema.TaggedEnum({
  Opened: {},
  /** The panel is in its place. */
  Settled: {},
  Closed: {},
  /** A range that counts at once. */
  Chose: { range: DateRange },
  /** The first click in the calendar, which then waits for the last day. */
  Began: { day: Schema.String },
  LetGo: {},
  PickedDays: { from: Schema.String, to: Schema.String },
  Typed: { end: End, day: Schema.NullOr(Schema.String) },
  /** To two months, or the one that there is room for, from this one on. */
  Turned: { month: Schema.String },
  Compared: { compare: DateRange.fields.compare },
  FoundRoom: { wide: Schema.Boolean },
});
type Msg = typeof Message.Type;

export const DateRangePickerEvents = UiSchema.TaggedEnum({ Chose: { range: DateRange } });

const PickerModel = Schema.Struct({
  open: Schema.Boolean,
  /** What the panel would choose. It counts once it is applied. */
  draft: DateRange,
  /** The day that was clicked first, while the calendar waits for the last one. */
  first: Schema.NullOr(Schema.String),
  /** A day of the last month in view. */
  month: Schema.String,
  /** Goes up when days are typed while the calendar waits: only another calendar stops waiting by itself. */
  round: Schema.Int,
  /** Whether two months fit beside each other. */
  wide: Schema.Boolean,
});
type Model = typeof PickerModel.Type;

/** How many months further the last one in view is than the first. */
const further = (wide: boolean): number => (wide ? 1 : 0);

/** The range as it stands: a day that was clicked is a range by itself until there is another. */
const asItStands = ({ draft, first }: Model): DateRange => (first === null ? draft : { ...draft, name: null, from: first, to: first });

const monthOf = (day: string) => day.slice(0, 7);

/** The last month in view, so that a day which was typed is: a first day goes to the left, and a last one to the right. */
const turnedTo = ({ from, to }: DateRange, end: typeof End.Type, month: string, wide: boolean, today: string): string => {
  const typed = end === "from" && from !== null ? from : to;
  if (monthOf(typed) <= monthOf(month) && monthOf(typed) >= monthOf(moveDay(month, { months: -further(wide) }))) return month;
  const last = end === "from" ? moveDay(typed, { months: further(wide) }) : typed;
  return last < today ? last : today;
};

/** Dates are written and read as 17/12/2026, and weeks begin on Monday, wherever the reader is. */
const LOCALE = "en-GB";
const asDate = (day: string) => DateTime.makeUnsafe(day);
const asDay = (date: DateTime.Utc) => DateTime.formatIsoDateUtc(date);

const focusRing = "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50";
const choice = cn("shrink-0 whitespace-nowrap rounded-md text-left text-muted-foreground transition-colors data-pressed:text-foreground", focusRing);

const InUse = Html.ref("UsualRangeInUse", "button");

const usualRanges = (h: Html.H<Msg>, model: Model, today: string) => {
  const chosen = asItStands(model);
  return ToggleGroup(h, {
    key: "usual",
    props: { value: chosen.name === null ? [] : [chosen.name], items: USUAL_RANGES.map(({ name }) => ({ value: name })), orientation: model.wide ? "vertical" : "horizontal" },
    // Nothing is pressed any more after a click on the one that was.
    onEmit: ({ value }) => {
      const usual = USUAL_RANGES.find(({ name }) => name === value[0]);
      return Message.Chose({ range: usual === undefined ? chosen : usualRange(usual.name, chosen.compare, today) });
    },
    view: (group) =>
      group
        .root(h.div.class("flex gap-1 overflow-x-auto border-b border-border/60 p-2 [scrollbar-width:none] md:w-40 md:flex-col md:gap-0.5 md:border-r md:border-b-0"))
        .attr("aria-label", "Usual ranges")
        .children(
          USUAL_RANGES.map(({ name, title }) => {
            const inUse = name === chosen.name;
            const button = h.button.class(cn(choice, "flex h-8 items-center justify-between gap-2 px-2.5 text-sm hover:bg-accent hover:text-foreground data-pressed:bg-accent"));
            return group.item({ element: inUse ? button.ref(InUse) : button, value: name }).key(name).children(title, inUse ? Icon(h, CheckIcon, { class: "size-3.5" }) : null);
          }),
        ),
  });
};

const typedDays = (h: Html.H<Msg>, model: Model, today: string) => {
  const { draft, first } = model;
  const last = lastDayShown(draft, today);
  const field = (end: typeof End.Type, label: string, day: string | null) =>
    h.label.class("flex items-center gap-2 text-xs text-muted-foreground").children(
      label,
      DateField(h, {
        key: end,
        props: { value: day === null ? null : asDate(day), locale: LOCALE },
        onEmit: { Committed: ({ date }) => Message.Typed({ end, day: date === null ? null : asDay(date) }) },
        view: (parts) =>
          parts.input(h.input.class(cn(inputClass, "w-29 text-foreground tabular-nums"))).attrs({ placeholder: parts.pattern, inputmode: "numeric", autocomplete: "off" }),
      }),
    );
  return h.div.class("flex flex-wrap items-center gap-x-4 gap-y-2").children(
    field("from", "From", first ?? draft.from),
    field("to", "To", first === null ? last : null),
    h.span
      .attr("role", "status")
      .class("w-full text-center text-xs text-muted-foreground sm:ml-auto sm:w-auto")
      .children(first !== null ? "Choose the last day" : draft.from === null ? "Since the first run" : counted(countDays({ from: draft.from, to: last }), "day")),
  );
};

const dayClass = cn(
  "relative flex h-10 w-full items-center justify-center rounded-lg text-sm tabular-nums outline-none focus-visible:z-10 focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring md:size-9",
  "not-data-in-range:hover:bg-accent disabled:pointer-events-none disabled:text-muted-foreground/40",
  // The days are one band, a new one in each week, and its two ends stand out.
  "data-in-range:rounded-none data-in-range:bg-accent data-in-range:in-[td:first-child]:rounded-l-lg data-in-range:in-[td:last-child]:rounded-r-lg",
  "data-range-end:rounded-r-lg data-range-end:bg-primary data-range-end:text-primary-foreground data-range-start:rounded-l-lg data-range-start:bg-primary data-range-start:text-primary-foreground",
  "data-today:after:absolute data-today:after:bottom-1 data-today:after:size-[3px] data-today:after:rounded-full data-today:after:bg-current",
);

/** The days of one or two months. `opensAt` marks the one that has the focus when the panel opens. */
const calendar = (h: Html.H<Msg>, { draft, month, round, wide }: Model, today: string, opensAt: View.Part<string, [], never>) => {
  const last = lastDayShown(draft, today);
  return RangeCalendar(h, {
    key: String(round),
    props: {
      value: { start: asDate(draft.from ?? EARLIEST_DAY), end: asDate(last) },
      month: asDate(moveDay(month, { months: -further(wide) })),
      months: 1 + further(wide),
      today: asDate(today),
      min: asDate(EARLIEST_DAY),
      max: asDate(today),
      firstDayOfWeek: 1,
      locale: LOCALE,
    },
    onEmit: {
      Picked: ({ start, end }) => Message.PickedDays({ from: asDay(start), to: asDay(end) }),
      RequestedMonth: ({ month: first }) => Message.Turned({ month: asDay(first) }),
    },
    view: (parts) => {
      const turn = cn("absolute top-0 z-10 flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4", focusRing);
      const dayButton = (date: DateTime.Utc) => {
        const day = asDay(date);
        const button = h.button
          .class(dayClass)
          .on("click", () => (parts.anchor === null ? Message.Began({ day }) : undefined))
          .on("keydown", ({ key }) => (parts.anchor !== null && key === "Escape" ? Message.LetGo() : undefined));
        return day === last ? opensAt(button) : button;
      };
      return parts.root(h.div.class("relative flex justify-center gap-6 outline-none")).children(
        parts.previous(h.button.class(cn(turn, "left-0"))).children(Icon(h, ChevronLeftIcon)),
        parts.next(h.button.class(cn(turn, "right-0"))).children(Icon(h, ChevronRightIcon)),
        ...parts.months.map((shown) =>
          // As high as a month of six weeks, so that what is below stays where it is.
          h.div.key(shown.title).class("min-h-79 flex-1 md:min-h-73 md:flex-none").children(
            shown.heading(h.div.class("flex h-9 items-center justify-center text-sm font-medium")).children(shown.title),
            shown.grid(h.table.class("w-full border-collapse")).children(
              h.thead.children(
                h.tr.children(
                  parts.weekdays.map(({ short }, index) => parts.weekday({ element: h.th.class("h-8 p-0 text-xs font-medium text-muted-foreground/72"), index }).children(short.slice(0, 2))),
                ),
              ),
              h.tbody.children(
                shown.weeks.map((week) =>
                  h.tr.children(
                    week.map((date) => {
                      const cell = shown.cell({ element: h.td.class("p-0 pb-0.5"), date });
                      // The days of the months around it stand in their own months only.
                      if (monthOf(asDay(date)) !== monthOf(asDay(shown.month))) return cell;
                      return cell.children(shown.day({ element: dayButton(date), date }).children(String(DateTime.getPartUtc(date, "day"))));
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    },
  });
};

const COMPARISONS = [
  { value: "before", title: "The period before" },
  { value: "year", title: "The same days a year ago" },
] as const;

const comparison = (h: Html.H<Msg>, range: DateRange) =>
  h.div.class("flex flex-wrap items-center gap-x-3 gap-y-2").children(
    h.label.class("flex items-center gap-2 text-sm").children(
      Switch(h, {
        label: "Compare with",
        checked: range.compare !== "none" && range.from !== null,
        disabled: range.from === null,
        onToggle: ({ checked }) => Message.Compared({ compare: checked ? "before" : "none" }),
      }),
      "Compare with",
    ),
    ToggleGroup(h, {
      key: "comparison",
      props: { value: [range.compare], items: COMPARISONS.map(({ value }) => ({ value })), disabled: comparedDays(range) === null },
      onEmit: ({ value }) => Message.Compared({ compare: COMPARISONS.find((other) => other.value === value[0])?.value ?? range.compare }),
      view: (group) =>
        group
          .root(h.div.class("flex rounded-lg bg-muted p-0.5 data-disabled:opacity-50"))
          .attr("aria-label", "What to compare with")
          .children(
            COMPARISONS.map(({ value, title }) =>
              group.item({ element: h.button.class(cn(choice, "h-7 px-2.5 text-xs data-pressed:bg-background data-pressed:shadow-sm")), value }).key(value).children(title),
            ),
          ),
    }),
  );

/** The days that it would be compared with, or why there are none. */
const comparedWords = (range: DateRange): string | null => {
  if (range.from === null) return "Nothing came before all time";
  const days = comparedDays(range);
  return days && daysInWords(days);
};

/** Goes to another range at once, and keeps the focus where it leads no further. */
const arrow = (h: Html.H<Msg>, to: DateRange | null, label: string, side: "left" | "right") =>
  PlainButton(h, {
    element: h.button
      .class(
        cn(
          "flex w-8 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-input/50 hover:text-foreground data-disabled:opacity-40 data-disabled:hover:bg-transparent [&_svg]:size-4",
          focusRing,
          side === "left" ? "rounded-l-[calc(var(--radius-lg)-1px)]" : "rounded-r-[calc(var(--radius-lg)-1px)]",
        ),
      )
      .attrs({ "aria-label": label, title: label }),
    props: { disabled: to === null, focusableWhenDisabled: true },
    onPress: to === null ? undefined : Message.Chose({ range: to }),
  }).children(Icon(h, side === "left" ? ChevronLeftIcon : ChevronRightIcon));

export const DateRangePicker = Html.component({
  name: "DateRangePicker",
  props: Schema.Struct({ range: DateRange, today: Schema.String }),
  model: PickerModel,
  message: Message,
  events: DateRangePickerEvents,
}).make({
  init: ({ props }) => ({ open: false, draft: props.range, first: null, month: props.today, round: 0, wide: false }),
  subscriptions: () => [HtmlSubscription.onMediaQuery("(min-width: 48rem)", (wide) => Message.FoundRoom({ wide }))],
  update: {
    Opened: ($) => $.evolve({ open: true, draft: $.props.range, first: null, month: lastDayShown($.props.range, $.props.today) }),
    // Where the usual ranges are a row that scrolls, the one in use may be out of sight.
    Settled: ($) => $.run(HtmlCommand.ScrollIntoView.make({ ref: InUse, options: { block: "nearest", inline: "center" } }).pipe(Command.asNoop)),
    Closed: ($) => $.evolve({ open: false }),
    Chose: ($, { range }) => $.evolve({ open: false }).emit(DateRangePickerEvents.Chose({ range })),
    Began: ($, { day }) => $.evolve({ first: day }),
    LetGo: ($) => $.evolve({ first: null }),
    PickedDays: ($, days) => $.evolve({ first: null, draft: { name: null, ...days, compare: $.model.draft.compare } }),
    Typed: ($, { end, day }) => {
      if (day === null) return $.model;
      const { first, month, round, wide } = $.model;
      const draft = withDay(asItStands($.model), end, day, $.props.today);
      return $.evolve({ draft, first: null, round: first === null ? round : round + 1, month: turnedTo(draft, end, month, wide, $.props.today) });
    },
    Turned: ($, { month }) => $.evolve({ month: moveDay(month, { months: further($.model.wide) }) }),
    Compared: ($, { compare }) => $.evolve({ draft: { ...$.model.draft, compare } }),
    FoundRoom: ($, { wide }) => $.evolve({ wide }),
  },
  view: (h, model) => {
    const { range, today } = h.props;
    const [before, after] = [rangeBefore(range, today), rangeAfter(range, today)];
    const chosen = asItStands(model);
    const { title, days } = rangeInWords(range, today);
    const control = h.id("control");
    return h.div.id(control).class("flex h-9 max-w-full rounded-lg border border-input bg-input/30").children(
      arrow(h, before, before === null ? "There is nothing before all time" : `Back to ${rangeInWords(before, today).title}`, "left"),
      Popover(h, {
        props: { open: model.open, anchor: control, side: "bottom", align: "end", sideOffset: 8, collisionPadding: 8 },
        onEmit: { RequestedOpen: () => Message.Opened(), RequestedClose: () => Message.Closed(), Settled: ({ open }) => (open ? Message.Settled() : undefined) },
        view: (popover) =>
          h.div.class("contents").children(
            popover
              .trigger({ element: h.button.class(cn("flex min-w-0 flex-1 items-center gap-2 border-x border-input px-3 text-sm transition-colors hover:bg-input/50 aria-expanded:bg-input/50", focusRing)) })
              .children(
                Icon(h, CalendarDaysIcon, { class: "size-4 shrink-0 text-muted-foreground" }),
                h.span.class("truncate font-medium").children(title),
                days && h.span.class("whitespace-nowrap text-xs text-muted-foreground tabular-nums").children(days),
                Icon(h, ChevronDownIcon, { class: "ml-auto size-4 shrink-0 text-muted-foreground" }),
              ),
            popover.portal(h.div)?.children(
              popover.positioner(h.div).children(
                popover
                  .popup(h.div)
                  .attr("aria-label", "Choose the days")
                  .class(
                    "max-h-(--available-height) w-[calc(100vw-1rem)] origin-(--transform-origin) overflow-y-auto rounded-xl border border-border bg-popover text-popover-foreground shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)] outline-none transition-[opacity,scale] duration-150 data-starting-style:scale-98 data-starting-style:opacity-0 data-ending-style:scale-98 data-ending-style:opacity-0 motion-reduce:transition-none md:flex md:w-auto",
                  )
                  .children(
                    usualRanges(h, model, today),
                    h.div.class("space-y-4 p-4").children(
                      typedDays(h, model, today),
                      calendar(h, model, today, popover.initialFocus),
                      h.div.class("space-y-3 border-t border-border/60 pt-4").children(
                        comparison(h, chosen),
                        h.div.class("flex items-center gap-2").children(
                          h.span.class("mr-auto text-xs text-muted-foreground tabular-nums").children(comparedWords(chosen)),
                          popover.close(Button(h, { variant: "ghost" })).children("Cancel"),
                          Button(h).on("click", () => Message.Chose({ range: chosen })).children("Apply"),
                        ),
                      ),
                    ),
                  ),
              ),
            ),
          ),
      }),
      arrow(h, after, after === null ? "There is nothing after today yet" : `On to ${rangeInWords(after, today).title}`, "right"),
    );
  },
});
