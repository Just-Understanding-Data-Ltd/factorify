import type { Html } from "effect/ui/html";
import { fmtDateTime, fmtDay, fmtFromNow, fmtShortTime } from "@wb/lib/format";

/** The day and the time of something. Where there is little room it breaks between the two, and nowhere else. */
export const DayAndTime = <Msg>(h: Html.H<Msg>, iso: string) =>
  h.time.attr("datetime", iso).children(
    h.span.class("whitespace-nowrap").children(fmtDay(iso)),
    " ",
    h.span.class("whitespace-nowrap").children(fmtShortTime(iso)),
  );

/** How long ago something was, with the exact time for who points at it, or only that until the page knows what time it is. */
export const FromNow = <Msg>(h: Html.H<Msg>, iso: string, now: number | null) =>
  now === null ? DayAndTime(h, iso) : h.time.attrs({ datetime: iso, title: fmtDateTime(iso) }).class("whitespace-nowrap").children(fmtFromNow(iso, now));
