import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Combobox } from "effect/ui/kit";
import { fieldLabelClass } from "@wb/components/ui/labelled-field";
import { Icon } from "@wb/lib/icon";
import { CheckIcon, ChevronDownIcon } from "@wb/lib/icons";
import { zoneInWords } from "@wb/lib/schedule-words";
import { ownZone, type ZoneChoice, ZoneChoiceSchema, zoneChoices, zonesFor } from "@wb/features/schedules/time-zones";

const Message = UiSchema.TaggedEnum({
  Opened: {},
  Closed: {},
  Typed: { text: Schema.String },
  Picked: { zone: Schema.String },
});

const itemsOf = (zones: ReadonlyArray<ZoneChoice>) => zones.map(({ value, label }) => ({ value, label }));

const TimeZoneEvents = UiSchema.TaggedEnum({ Picked: { zone: Schema.String } });

/** A time zone to choose from all that there are, by typing a city or what its time is called. */
export const TimeZoneSelect = Html.component({
  name: "TimeZoneSelect",
  props: Schema.Struct({ value: Schema.String }),
  /** The zones are made when the list opens, and once: there are over 400. */
  model: Schema.Struct({ open: Schema.Boolean, typed: Schema.String, zones: Schema.Array(ZoneChoiceSchema) }),
  message: Message,
  events: TimeZoneEvents,
}).make({
  init: () => ({ open: false, typed: "", zones: [] }),
  update: {
    Opened: ($) => $.evolve({ open: true, typed: "", zones: zoneChoices(ownZone(), $.props.value) }),
    Closed: ($) => $.evolve({ open: false }),
    Typed: ($, { text }) => $.evolve({ typed: text }),
    Picked: ($, { zone }) => $.evolve({ open: false }).emit(TimeZoneEvents.Picked({ zone })),
  },
  view: (h, { open, typed, zones }) => {
    const own = ownZone();
    const byName = new Map(zones.map((zone) => [zone.value, zone]));
    return Combobox(h, {
      props: {
        open,
        value: h.props.value,
        inputValue: typed,
        items: itemsOf(zones),
        filteredItems: itemsOf(zonesFor(zones, typed)),
        inputInPopup: true,
        autoHighlight: true,
        sideOffset: 4,
      },
      onEmit: {
        RequestedOpen: () => Message.Opened(),
        RequestedClose: () => Message.Closed(),
        RequestedInputValue: ({ inputValue }) => Message.Typed({ text: inputValue }),
        Picked: ({ value }) => (typeof value === "string" ? Message.Picked({ zone: value }) : undefined),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: (combobox) =>
        h.div.class("min-w-0 space-y-1.5").children(
          combobox.label(h.div.class(fieldLabelClass)).children("Time zone"),
          combobox
            .trigger(
              h.button.class(
                "flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-input bg-input/30 pr-2.5 pl-2.5 text-base outline-none transition-colors hover:bg-input/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:h-8 md:text-sm",
              ),
            )
            .children(h.span.class("truncate").children(zoneInWords(h.props.value)), Icon(h, ChevronDownIcon, { class: "size-4 shrink-0 text-muted-foreground" })),
          combobox.positioner(h.div.class("overflow-visible bg-transparent")).children(
            combobox
              .popup(
                h.div.class(
                  "flex max-h-[min(20rem,var(--available-height))] w-[max(var(--anchor-width),20rem)] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-xl outline-none",
                ),
              )
              .children(
                combobox
                  .input(h.input.class("h-10 w-full shrink-0 border-b border-border bg-transparent px-3 text-base outline-none placeholder:text-muted-foreground md:text-sm"))
                  // It belongs to no form, so that Enter never sends the one around it.
                  .attrs({ placeholder: "Find a city or a time zone", form: "none" }),
                combobox.list(h.div.class("min-h-0 flex-1 overflow-y-auto overscroll-contain p-1")).children(
                  combobox.items.map(({ value }) => {
                    const { city = value, known = "" } = byName.get(value) ?? {};
                    return combobox
                      .item({
                        element: h.div.class("grid min-h-9 cursor-pointer grid-cols-[minmax(0,1fr)_1rem] items-center gap-2 rounded-md px-2 py-1 text-sm outline-none select-none data-highlighted:bg-accent sm:min-h-8"),
                        value,
                      })
                      .children(
                        h.span.class("flex min-w-0 flex-wrap items-baseline gap-x-2").children(
                          h.span.children(city),
                          h.span.class("text-xs text-muted-foreground").children(value === own ? "Your time zone" : known),
                        ),
                        combobox.itemIndicator({ element: h.span.class("inline-flex"), value })?.children(Icon(h, CheckIcon, { class: "size-4" })),
                      );
                  }),
                ),
                combobox.empty(h.div.class("px-3 pb-3 text-sm text-muted-foreground empty:hidden")).children("There is no time zone of that name"),
              ),
          ),
        ),
    });
  },
});
