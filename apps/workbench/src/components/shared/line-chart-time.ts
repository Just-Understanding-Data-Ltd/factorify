/** What the steps of a chart over time are called where the reader is: under the chart, and wherever its values are told. */
import { DateTime, Schema } from "effect";
import { moveDay } from "@factorify/application/control-plane/schemas";
import { dayFormat, dayIn, daysInWords, monthInWords } from "@wb/lib/date-range";
import { clockTime } from "@wb/lib/format";
import { strideFor } from "./line-chart-scale";

/** One step of a chart. One that only the compared line has is without a name of its own, and the other way round. */
export const ChartStep = Schema.Struct({
  /** What it has in common with the step it lies over: "09:00 to 10:00". */
  title: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  /** The step it lies over. */
  compared: Schema.NullOr(Schema.String),
});

export const Tick = Schema.Struct({
  /** So many steps from the left. */
  at: Schema.Number,
  text: Schema.String,
  /** Left out where there is little room. */
  minor: Schema.Boolean,
});
type Tick = typeof Tick.Type;

interface Period {
  readonly steps: ReadonlyArray<{ readonly start: string }>;
  readonly end: string;
}

interface Steps {
  readonly by: "hour" | "day" | "week" | "month";
  /** Now, or the end of the range when it is over. */
  readonly until: string;
  readonly range: Period;
  /** What the range is laid over, first step over first step. */
  readonly compared: Period | null;
}

/** The steps of a period with their days, and with their hours when they are hours. */
const read = ({ steps, end }: Period, timeZone: string) => {
  const all = steps.map(({ start }, index) => {
    const past = steps[index + 1]?.start ?? end;
    const { hour, minute } = DateTime.toParts(DateTime.makeZonedUnsafe(start, { timeZone }));
    const day = dayIn(start, timeZone);
    return { start, past, day, days: { from: day, to: moveDay(dayIn(past, timeZone), { days: -1 }) }, hour, minute, hours: `${clockTime(hour, minute)} to ${clockTime(hour + 1, minute)}` };
  });
  // A day on which the clocks go back has an hour twice.
  return all.map((step, index) => ({ ...step, hours: all[index - 1]?.hours === step.hours ? `${step.hours} again` : step.hours }));
};
type ReadStep = ReturnType<typeof read>[number];

const dayAndMonth = dayFormat({ day: "numeric", month: "short" });
const monthAndYear = dayFormat({ month: "short", year: "numeric" });
const weekday = (day: string, year = false): string => daysInWords({ from: day, to: day }, { year });

/** The hours of one day, or midnight and noon of more of them. */
const hourTicks = (steps: ReadonlyArray<ReadStep>): ReadonlyArray<Tick> => {
  const one = steps[0]?.day === steps.at(-1)?.day;
  const marked = steps.flatMap((step, at): ReadonlyArray<Tick> => {
    const before = steps[at - 1];
    const text = clockTime(step.hour, step.minute);
    if (before?.day !== step.day) return [{ at, text: one ? text : weekday(step.day), minor: false }];
    if (before.hour === step.hour || step.hour % (one ? 3 : 12) !== 0) return [];
    return [{ at, text, minor: !one || step.hour % 6 !== 0 }];
  });
  return one ? [...marked, { at: steps.length, text: "24:00", minor: false }] : marked;
};

/** Labels in the middle of every so many steps, and half of them where there is little room. */
const spacedTicks = (steps: ReadonlyArray<ReadStep>, strides: ReadonlyArray<number>, words: (day: string) => string): ReadonlyArray<Tick> => {
  const stride = strideFor(steps.length, strides);
  return steps.flatMap(({ day }, index) => (index % stride === 0 ? [{ at: index + 0.5, text: words(day), minor: (index / stride) % 2 === 1 }] : []));
};

const ticksOf = (by: Steps["by"], steps: ReadonlyArray<ReadStep>): ReadonlyArray<Tick> => {
  switch (by) {
    case "hour":
      return hourTicks(steps);
    case "day":
      return spacedTicks(steps, [1, 2, 7, 14, 28], steps.length <= 7 ? weekday : dayAndMonth);
    case "week":
      return spacedTicks(steps, [1, 2, 4, 8, 13], dayAndMonth);
    case "month":
      return spacedTicks(steps, [1, 2, 3, 6, 12, 24, 60, 120], monthAndYear);
  }
};

/** The steps of a range over those that it is compared with, as many as the longer of the two has. */
export const timeAxis = ({ by, until, range, compared }: Steps, timeZone: string) => {
  const own = read(range, timeZone);
  const others = compared === null ? [] : read(compared, timeZone);
  const year = new Set([...own, ...others].map(({ day }) => day.slice(0, 4))).size > 1;
  const nameOf = ({ day, days }: ReadStep) => (by === "month" ? monthInWords(days) : by === "hour" ? weekday(day, year) : daysInWords(days, { year }));
  const under = own.findIndex(({ start, past }) => start < until && until < past);

  const steps = Array.from({ length: Math.max(own.length, others.length) }, (_, index) => {
    const [step, other] = [own[index], others[index]];
    const [name, beside] = [step === undefined ? null : nameOf(step), other === undefined ? null : nameOf(other)];
    const soFar = (words: string | null) => (index === under && words !== null ? `${words}, so far` : words);
    if (by !== "hour") return { title: null, name: soFar(name), compared: beside };
    const hours = step?.hours ?? null;
    // On a day on which the clocks change, an hour lies over another one.
    return { title: soFar(hours), name, compared: other === undefined || other.hours === hours ? beside : `${beside}, ${other.hours}` };
  });
  return { steps, ticks: ticksOf(by, own), underWay: under === -1 ? null : under };
};
