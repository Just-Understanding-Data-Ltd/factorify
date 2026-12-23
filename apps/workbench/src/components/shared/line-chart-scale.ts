/** Where everything in a line chart goes, in hundredths of its width and height, so that it fits a frame of any size. */
import { fmtNumber } from "@wb/lib/format";

export interface Scale {
  readonly min: number;
  readonly max: number;
  /** The numbers that are marked on it, the lowest first. */
  readonly ticks: ReadonlyArray<number>;
}

const MOST_TICKS = 5;
/** Fewer than so many in all, and a run more or less would look like a mountain. */
const LEAST_SPAN = 4;

/** The smallest whole step of 1, 2 or 5 with noughts after it that takes few enough to cover a span. */
const roundStep = (span: number): number => {
  for (let power = 1; ; power *= 10) {
    const step = [1, 2, 5].map((digit) => digit * power).find((candidate) => span / candidate <= MOST_TICKS);
    if (step !== undefined) return step;
  }
};

/**
 * A scale that all the values fit on, none of them below nought. It ends where `from` and `to` say, or a round step past
 * the values where they are null. Without a value it begins at nought.
 */
export const scaleOf = (values: ReadonlyArray<number | null>, { from, to }: { readonly from: number | null; readonly to: number | null }): Scale => {
  const known = values.filter((value) => value !== null);
  const highest = to ?? Math.max(from ?? 0, ...known);
  const lowest = known.length === 0 ? 0 : Math.min(highest, ...known);
  // A line does not run along the foot of a chart that does not begin at nought.
  const foot = from ?? Math.max(lowest - (highest - lowest) / 10, 0);
  const top = to ?? Math.max(highest, foot + LEAST_SPAN);
  const bottom = from ?? Math.min(foot, top - LEAST_SPAN);
  const step = roundStep(top - bottom);
  const [min, max] = [from ?? Math.floor(bottom / step) * step, to ?? Math.ceil(top / step) * step];
  return { min, max, ticks: Array.from({ length: Math.floor((max - min) / step) + 1 }, (_, index) => min + index * step) };
};

const hundredths = (part: number): number => Math.round(part * 10_000) / 100;

/** How far a value stands from the top. */
export const heightOn = ({ min, max }: Pick<Scale, "min" | "max">, value: number): number => hundredths((max - value) / (max - min));

/** How far the middle of a step is from the left. */
export const middleOf = (index: number, count: number): number => hundredths((index + 0.5) / count);

interface Point {
  readonly x: number;
  readonly y: number;
}

interface DrawnLine {
  /** Through the steps that are over, with a gap where there is no value. */
  readonly path: string;
  /** From there to the step that is under way, whose value may still change. */
  readonly open: string;
  /** Values with none beside them, which no line goes through. */
  readonly alone: ReadonlyArray<Point>;
  readonly last: Point | null;
}

/** A line through the middle of each step that has a value. */
export const drawLine = (
  values: ReadonlyArray<number | null>,
  { scale, count, underWay }: { readonly scale: Pick<Scale, "min" | "max">; readonly count: number; readonly underWay: number | null },
): DrawnLine => {
  const points = values.map((value, index) => (value === null ? null : { x: middleOf(index, count), y: heightOn(scale, value) }));
  const at = (index: number): Point | null => points[index] ?? null;
  const to = (command: "M" | "L", { x, y }: Point) => `${command}${x} ${y}`;
  const path = points.map((point, index) => {
    if (point === null || index === underWay) return "";
    if (at(index - 1) !== null) return to("L", point);
    return at(index + 1) === null || index + 1 === underWay ? "" : to("M", point);
  });
  const [before, open] = underWay === null ? [null, null] : [at(underWay - 1), at(underWay)];
  return {
    path: path.join(""),
    open: before === null || open === null ? "" : to("M", before) + to("L", open),
    alone: points.flatMap((point, index) => (point === null || at(index - 1) !== null || at(index + 1) !== null ? [] : [point])),
    last: points.filter((point) => point !== null).at(-1) ?? null,
  };
};

/** Whether things at these heights are so far from one another that their names do not touch. */
export const areApart = (heights: ReadonlyArray<number>, gap: number): boolean =>
  [...heights].sort((a, b) => a - b).every((height, index, sorted) => height - (sorted[index - 1] ?? -Infinity) >= gap);

const MOST_LABELS = 8;

/** Which of the steps has a label, as in "every seventh": the first of these distances that leaves room between them. */
export const strideFor = (count: number, strides: ReadonlyArray<number>): number =>
  strides.find((stride) => count / stride <= MOST_LABELS) ?? strides.at(-1) ?? 1;

/** The step that a key leads to, or null for a key that leads nowhere. */
export const stepAfterKey = (key: string, index: number, count: number): number | null => {
  switch (key) {
    case "ArrowLeft":
      return Math.max(index - 1, 0);
    case "ArrowRight":
      return Math.min(index + 1, count - 1);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
};

const short = new Intl.NumberFormat("en-GB", { notation: "compact", maximumFractionDigits: 1 });

/** A number beside the scale, all of them written in the same way: "1,500", or "2.5k" on one that goes to ten thousand. */
export const onScale = (value: number, top: number): string => (top < 10_000 ? fmtNumber(value) : short.format(value));
