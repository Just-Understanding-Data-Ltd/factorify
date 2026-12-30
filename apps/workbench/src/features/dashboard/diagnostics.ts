/** Where the work of each factory goes and where it fails, in the words of the page. */
import type { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { countDays } from "@factorify/application/control-plane/schemas";
import type { DateRange } from "@wb/lib/date-range";
import { fmtDuration, fmtNumber, fmtUsd } from "@wb/lib/format";

export type Diagnostics = typeof cp.studio.getDiagnostics.output.Type;
type Period = Diagnostics["factories"][number]["range"];
type Component = Period["components"][number];

/** The control plane follows every run of the days through its log, and tells no more days than these at once. */
const MOST_DAYS = 92;

/** The days to ask about, or null for a range that is too long to follow: all time, or more than a quarter. */
export const daysToDiagnose = ({ from, to }: DateRange): { readonly from: string; readonly to: string } | null =>
  from === null || countDays({ from, to }) > MOST_DAYS ? null : { from, to };

const NOBODY_SAID = "-";

const rate = (perHour: number | null): string => (perHour === null ? NOBODY_SAID : `${Math.round(perHour * 100) / 100}/h`);
const middle = (spread: { readonly medianMs: number; readonly p90Ms: number } | null): string => (spread === null ? NOBODY_SAID : `${fmtDuration(spread.medianMs)} (p90 ${fmtDuration(spread.p90Ms)})`);
const time = (ms: number | null): string => (ms === null ? NOBODY_SAID : fmtDuration(ms));

/** How a figure changed against the days that the range is held against, where it is worse or better by a tenth at least. */
const against = (now: number | null | undefined, before: number | null | undefined): string | null => {
  if (now === null || now === undefined || before === null || before === undefined || before <= 0) return null;
  const change = (now - before) / before;
  return Math.abs(change) < 0.1 ? null : `${change > 0 ? "+" : "-"}${Math.round(Math.abs(change) * 100)}%`;
};

const withChange = (words: string, change: string | null): string => (change === null ? words : `${words}, ${change}`);

const componentName = ({ kind, program, model }: Component): string => [kind, program, model].filter((part) => part !== null).join(" · ");

/** One line for each factory: what went through, how long it took and waited, what failed, the GPU, the cost and where the time goes. */
export const factoriesInWords = ({ factories }: Diagnostics) =>
  factories.map(({ factoryId, now, range, compared }) => {
    const [slowest] = range.workflowSteps;
    const [failure] = range.failures;
    return {
      factoryId,
      figures: [
        { label: "Started", value: fmtNumber(range.started) },
        { label: "Finished", value: `${fmtNumber(range.finished)} (${rate(range.finishedPerHour)})` },
        { label: "Failed", value: withChange(fmtNumber(range.failed), against(range.failed, compared?.failed)) },
        { label: "A run took", value: withChange(middle(range.took), against(range.took?.medianMs, compared?.took?.medianMs)) },
        { label: "Of that it waited", value: middle(range.waited) },
        { label: "Queued now", value: fmtNumber(now.queued) },
        { label: "Waits for a person", value: fmtNumber(now.waitingForPerson) },
        { label: "On the GPU", value: time(range.gpuMs) },
        { label: "A passed run cost", value: range.costPerPassedMillicents === null ? NOBODY_SAID : fmtUsd(Math.round(range.costPerPassedMillicents)) },
      ],
      slowest: slowest === undefined ? null : `Most time goes to the step ${slowest.step}: ${time(slowest.totalMs)} in ${fmtNumber(slowest.ended)} ${slowest.ended === 1 ? "try" : "tries"}, ${fmtNumber(slowest.failed)} failed`,
      failure: failure === undefined ? null : `Fails most at ${failure.step ?? "no step"}${failure.cause === null ? "" : ` of ${failure.cause}`}: ${fmtNumber(failure.count)}`,
    };
  });

/** One line for each component of all the work, the one that took the most time first. */
export const componentsInWords = ({ all }: Diagnostics) =>
  all.range.components.map((component) => {
    const { ended, endedPerHour, cacheHits, failed, retries, took, waited, totalMs, source, within } = component;
    return {
      key: `${source} ${within} ${componentName(component)}`,
      name: componentName(component),
      where: within === "step" ? "a part of a step" : source === "activity" ? "an activity of a run" : "a step",
      cells: [`${fmtNumber(ended)} (${rate(endedPerHour)})`, fmtNumber(cacheHits), fmtNumber(failed), fmtNumber(retries), middle(took), middle(waited), time(totalMs)],
    };
  });

export const COMPONENT_COLUMNS = ["Ended", "Kept work answered", "Failed", "Later tries", "Took", "Waited", "In all"] as const;
