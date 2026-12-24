/** What came of the runs in a range of days, as a person reads it: figures with how they changed, and what the charts draw. */
import { counted } from "@factorify/application/control-plane/schemas";
import type { LineChartProps } from "@wb/components/shared/line-chart";
import { timeAxis } from "@wb/components/shared/line-chart-time";
import { comparedInWords, type DateRange, rangeInSentence, rangeInWords } from "@wb/lib/date-range";
import { fmtNumber, fmtUsd, inPercent } from "@wb/lib/format";
import type { OutcomesData } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";

type Period = OutcomesData["range"];
type Tone = "good" | "bad" | "plain";

export interface Figure {
  readonly label: string;
  readonly value: string;
  readonly change: { readonly words: string; readonly tone: Tone } | null;
}

const finishedIn = ({ passed, failed }: Period): number => passed + failed;
const shareIn = (period: Period): number | null => (finishedIn(period) === 0 ? null : inPercent(period.passed / finishedIn(period)));
const averageIn = ({ scores }: Pick<Period, "scores">): number | null => scores && Math.round(scores.average * 10) / 10;
const isQuiet = ({ passed, failed, scores, spentMillicents }: Omit<Period, "steps" | "end">): boolean => passed + failed + spentMillicents === 0 && scores === null;

/** Turned down by a person, failed or out of time: all that finished and did not pass. */
const NOT_PASSED = "Did not pass";

/** `more` says whether it is good or bad that there is more of it. */
const FIGURES: ReadonlyArray<{
  readonly label: string;
  readonly of: (period: Period) => number | null;
  readonly inWords: (value: number) => string;
  readonly more: Tone;
  readonly changeInWords?: (by: number) => string;
}> = [
  { label: "Runs finished", of: finishedIn, inWords: fmtNumber, more: "plain" },
  { label: "Passed", of: ({ passed }) => passed, inWords: fmtNumber, more: "good" },
  { label: NOT_PASSED, of: ({ failed }) => failed, inWords: fmtNumber, more: "bad" },
  { label: "Share that passed", of: shareIn, inWords: (share) => `${share}%`, more: "good", changeInWords: (by) => counted(by, "point") },
  { label: "Average score", of: averageIn, inWords: fmtNumber, more: "good" },
  { label: "Money spent", of: ({ spentMillicents }) => spentMillicents, inWords: fmtUsd, more: "plain" },
];

/** The figures of a period, and how they differ from those `before` it, which are called `against`. */
const figuresOf = (period: Period, before: Period | null, against: string | null): ReadonlyArray<Figure> =>
  FIGURES.map(({ label, of, inWords, more, changeInWords = inWords }) => {
    const [value, other] = [of(period), before && of(before)];
    const by = value === null || other === null ? null : value - other;
    const change = (): Figure["change"] => {
      if (by === null) return null;
      if (by === 0) return { words: `Same as ${against}`, tone: "plain" };
      const tone = more === "plain" ? "plain" : by > 0 === (more === "good") ? "good" : "bad";
      return { words: `${by > 0 ? "+" : "-"}${changeInWords(Math.abs(by))} from ${against}`, tone };
    };
    return { label, value: value === null ? "-" : inWords(value), change: change() };
  });

const spreadOf = ({ scores }: Pick<Period, "scores">): string | null =>
  scores && (scores.lowest === scores.highest ? fmtNumber(scores.lowest) : `${fmtNumber(scores.lowest)} to ${fmtNumber(scores.highest)}`);

const markOf = (passMarks: ReadonlyArray<number>): LineChartProps["mark"] => {
  const [lowest, highest] = [passMarks[0], passMarks.at(-1)];
  if (lowest === undefined || highest === undefined) return null;
  return lowest === highest ? { name: `Pass mark ${fmtNumber(lowest)}`, values: [lowest] } : { name: `Pass marks ${fmtNumber(lowest)} to ${fmtNumber(highest)}`, values: [lowest, highest] };
};

/** `range` is the one that the outcomes are of. */
export const outcomesInWords = ({ outcomes, range, today, timeZone }: { readonly outcomes: OutcomesData; readonly range: DateRange; readonly today: string; readonly timeZone: string }) => {
  const { by, until, passMarks } = outcomes;
  const isUnderWay = until < outcomes.range.end;
  const against = outcomes.compared === null ? null : comparedInWords(range);
  // Days on which nothing happened are nothing to compare with. On others it may have happened later than it is now.
  const compared = outcomes.compared?.steps.every(isQuiet) ? null : outcomes.compared;
  const before = compared === null || isQuiet(compared) ? null : compared;
  const about = before === null ? `Nothing from ${against} to compare with${compared === null ? "" : " yet"}` : `Compared with ${against}${isUnderWay ? ", by this time" : ""}`;

  const axis = timeAxis({ ...outcomes, compared }, timeZone);
  /** One thing of each step, or null for a step to come. */
  const along = <A>(of: (step: Period["steps"][number]) => A | null) => ({
    values: outcomes.range.steps.map((step) => (step.start < until ? of(step) : null)),
    compared: (compared?.steps ?? []).map(of),
  });
  const chart = (what: string, count: number) => ({
    ...axis,
    title: `${what} ${rangeInSentence(range)}, by the ${by}`,
    range: rangeInWords(range, today).title,
    compared: compared && against && sentence(against),
    empty: count > 0 ? null : [`No ${what.toLowerCase()}`, isUnderWay && "yet", range.from !== null && rangeInSentence(range)].filter((words) => words).join(" "),
  });

  const runs: LineChartProps = {
    ...chart("Runs finished", finishedIn(outcomes.range)),
    lines: [
      { name: "Passed", colour: "good", ...along(({ passed }) => passed) },
      { name: NOT_PASSED, colour: "bad", ...along(({ failed }) => failed) },
    ],
    details: [],
    mark: null,
    ends: { from: 0, to: null },
  };
  const scores: LineChartProps = {
    ...chart("Scores", outcomes.range.scores?.count ?? 0),
    lines: [{ name: "Average", colour: "plain", ...along(({ scores }) => scores && scores.average) }],
    details: [
      { name: "Low to high", ...along(spreadOf) },
      { name: "Scores given", ...along(({ scores }) => scores && fmtNumber(scores.count)) },
    ],
    mark: markOf(passMarks),
    ends: { from: null, to: 100 },
  };
  return {
    /** There is little room under a figure, and `about` says how many days "before" is. */
    figures: figuresOf(outcomes.range, before, against && against.replace(/^the .* before$/, "before")),
    /** What the figures are held against. */
    about: against && about,
    runs,
    scores,
  };
};
