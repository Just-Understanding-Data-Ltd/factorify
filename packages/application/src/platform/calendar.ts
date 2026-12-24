/**
 * Days of the calendar, which the workbench and the control plane reckon with alike. A day is text such as 2026-12-17:
 * days in this form sort as they follow each other, and say nothing of a time zone.
 */
import { DateTime, Option, Schema } from "effect";
import { DAY_MS } from "@factorify/runtime";

/** A day, and what it is for. That is said of the text, because what is said of a check does not get into the API reference. */
export const calendarDay = (description: string) =>
  Schema.String.annotate({ description }).pipe(
    Schema.check(
      Schema.makeFilter((text) =>
        // A date that does not exist, such as 31 February, is read as one in the next month.
        Option.exists(DateTime.make(text), (day) => DateTime.formatIsoDateUtc(day) === text) ? undefined : "Give a day of the calendar, such as 2026-12-17",
      ),
    ),
  );
export const CalendarDaySchema = calendarDay("A day of the calendar, such as 2026-12-17.");

/** These days, both ends included. */
export interface CalendarDays {
  readonly from: string;
  readonly to: string;
}

export const moveDay = (day: string, by: Partial<DateTime.DateTime.PartsForMath>): string => DateTime.formatIsoDateUtc(DateTime.add(DateTime.makeUnsafe(day), by));

/** The week or the month that a day is in. A week begins on Monday. */
export const daysAround = (day: string, unit: "week" | "month"): CalendarDays => ({
  from: DateTime.formatIsoDateUtc(DateTime.startOf(DateTime.makeUnsafe(day), unit, { weekStartsOn: 1 })),
  to: DateTime.formatIsoDateUtc(DateTime.endOf(DateTime.makeUnsafe(day), unit, { weekStartsOn: 1 })),
});

export const countDays = ({ from, to }: CalendarDays): number =>
  (DateTime.makeUnsafe(to).epochMilliseconds - DateTime.makeUnsafe(from).epochMilliseconds) / DAY_MS + 1;
