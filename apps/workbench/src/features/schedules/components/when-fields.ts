/** When a schedule runs: how often first, then only what that needs, and the next times that come of it. */
import { computeUpcomingFireIsos, parseCronExpression } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { Input } from "@wb/components/ui/input";
import { fieldHintClass, fieldLabelClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Segmented, Toggles } from "@wb/components/ui/toggle-group";
import { TimeZoneSelect } from "@wb/features/schedules/components/time-zone-select";
import { cronOf, type Repeat, repeating, type TimingChoice, whatTimingLacks } from "@wb/features/schedules/timing-choice";
import { capitalised, fmtDayAndTime, WEEKDAYS } from "@wb/lib/format";
import { inOrdinal, timingInWords } from "@wb/lib/schedule-words";

/** A control that is easy to touch on a phone, where text that is smaller than this makes the page zoom in. */
export const controlClass = "h-9 text-base sm:h-8 md:text-sm";

const REPEATS: ReadonlyArray<{ readonly value: Repeat; readonly label: string }> = [
  { value: "hourly", label: "Hourly" },
  { value: "daily", label: "Daily" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
  { value: "custom", label: "Custom" },
];

/** The days as a week goes, from Monday. */
const DAYS = [1, 2, 3, 4, 5, 6, 0].map((day) => ({ value: String(day), label: (WEEKDAYS[day] ?? "").slice(0, 2), name: WEEKDAYS[day] ?? "" }));
const MONTH_DAYS = Array.from({ length: 31 }, (_, index) => ({ value: String(index + 1), label: inOrdinal(index + 1) }));

/** The next three times, by the clock of the schedule's zone, and by the reader's own where that says something else. */
const NextTimes = <Msg>(h: Html.H<Msg>, cronExpr: string, timezone: string, now: number) => {
  const times = computeUpcomingFireIsos(cronExpr, timezone, 3, new Date(now));
  if (times.length === 0) return null;
  return h.div.class("space-y-1.5").children(
    h.div.class(fieldLabelClass).children("Next times"),
    h.ul.class("grid gap-x-3 gap-y-1.5 text-sm text-muted-foreground sm:grid-cols-3").children(
      times.map((iso) => {
        const there = fmtDayAndTime(iso, now, timezone);
        const here = fmtDayAndTime(iso, now);
        return h.li.key(iso).children(capitalised(there), here === there ? null : h.span.class("block text-xs").children(`${capitalised(here)}, your time`));
      }),
    ),
  );
};

export const WhenFields = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly timing: TimingChoice;
    readonly timezone: string;
    readonly now: number;
    readonly onTiming: (timing: TimingChoice) => Msg;
    readonly onZone: (event: { readonly zone: string }) => Msg;
  },
) => {
  const { timing, timezone, now, onTiming } = opts;
  const cronExpr = cronOf(timing);
  const lacks = whatTimingLacks(timing);
  const zone = parseCronExpression("* * * * *", timezone);
  const zoneSelect = h.div.class("min-w-0 space-y-1.5").children(
    TimeZoneSelect(h, { key: "time zone", props: { value: timezone }, onEmit: opts.onZone }),
    zone.ok ? null : h.p.class("text-xs leading-relaxed text-red-300").children(zone.message),
  );
  const time = LabelledField(
    h,
    { label: "Time", wrong: timing.time === "" ? "Choose a time" : undefined },
    Input(h, { class: `${controlClass} [color-scheme:dark]`, props: { value: timing.time }, onUpdate: ({ value }) => onTiming({ ...timing, time: value }) }).attr("type", "time"),
  );

  const fields = () => {
    switch (timing.repeat) {
      case "hourly":
        return h.div.class("grid gap-4 sm:grid-cols-2").children(
          LabelledField(
            h,
            { label: "Minutes past the hour", wrong: lacks },
            Input(h, { class: controlClass, props: { value: timing.minute }, onUpdate: ({ value }) => onTiming({ ...timing, minute: value }) }).attr("inputmode", "numeric"),
          ),
          zoneSelect,
        );
      case "monthly":
        return h.div.class("grid gap-4 sm:grid-cols-3").children(
          LabelledField(
            h,
            { label: "Day of the month", hint: Number(timing.monthDay) > 28 ? "Left out in a month that has none" : undefined },
            NativeSelect(h, { class: `w-full ${controlClass}`, value: timing.monthDay, onChange: ({ value }) => onTiming({ ...timing, monthDay: value }) }).children(nativeSelectOptions(h, MONTH_DAYS)),
          ),
          time,
          zoneSelect,
        );
      case "custom": {
        const read = parseCronExpression(timing.cronExpr);
        return h.div.class("grid gap-4 sm:grid-cols-2").children(
          LabelledField(
            h,
            {
              label: "Cron expression",
              hint: read.ok ? (timingInWords(timing.cronExpr) ?? "Minute, hour, day of the month, month and day of the week") : undefined,
              wrong: lacks ?? (read.ok ? undefined : read.message),
            },
            Input(h, { class: `${controlClass} font-mono`, props: { value: timing.cronExpr }, onUpdate: ({ value }) => onTiming({ ...timing, cronExpr: value }) }).attrs({
              placeholder: "0 7 * * 1-5",
              autocapitalize: "off",
              spellcheck: "false",
            }),
          ),
          zoneSelect,
        );
      }
      default:
        return h.div.class("grid gap-4 sm:grid-cols-2").children(time, zoneSelect);
    }
  };

  return h.div.class("space-y-4").children(
    h.div.class("space-y-1.5").children(
      h.div.class(fieldLabelClass).children("When"),
      Segmented(h, {
        class: "grid grid-cols-3 sm:grid-cols-6",
        label: "When",
        value: timing.repeat,
        options: REPEATS,
        onPick: ({ value }) => onTiming(repeating(timing, value)),
      }),
    ),
    timing.repeat === "weekly"
      ? h.div.class("space-y-1.5").children(
          h.div.class(fieldLabelClass).children("On"),
          Toggles(h, { label: "Days", value: timing.days.map(String), options: DAYS, onPick: ({ value }) => onTiming({ ...timing, days: value.map(Number) }) }),
          timing.days.length === 0 ? h.p.class("text-xs text-red-300").children("Choose at least one day") : null,
        )
      : null,
    fields(),
    cronExpr === undefined ? h.p.class(fieldHintClass).children("The next times show here once this is complete.") : NextTimes(h, cronExpr, timezone, now),
  );
};
