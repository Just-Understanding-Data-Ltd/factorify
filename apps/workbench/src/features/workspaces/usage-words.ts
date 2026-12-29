/** What a workspace has spent and runs, against what its budget lets it, in words and as a share. */
import { MILLICENTS_PER_USD } from "@factorify/application/control-plane/schemas";
import { fmtNumber, fmtUsd, inPercent, MONTHS } from "@wb/lib/format";
import type { WorkspaceBudget, WorkspaceUsage } from "@wb/lib/types";

/** How a figure stands against its limit: within it, close to it, or at it. */
export type Tone = "ok" | "near" | "over";

/** From this share of a cap on, a workspace is said to be close to it. */
const NEAR = 0.8;

/** Dollars as they are said: to the cent, or as finely as they are counted when it is less than one, so that a little is not said to be nothing. */
export const dollars = (usd: number): string => {
  const millicents = Math.round(usd * MILLICENTS_PER_USD);
  return millicents === 0 || millicents >= 1000 ? fmtUsd(millicents) : `$${(millicents / MILLICENTS_PER_USD).toFixed(5).replace(/0+$/, "")}`;
};

/** A figure against its limit, as a bar shows it. */
export interface Gauge {
  /** How full the bar is, from 0 to 100. */
  readonly percent: number;
  readonly tone: Tone;
  /** What it says, such as "$12.40 of $50.00". */
  readonly text: string;
  /** The same for who cannot see the bar: "25% of the monthly budget is spent". */
  readonly said: string;
}

/** What was spent this month against the monthly cap, or undefined for a workspace without one. */
export const spendGauge = ({ budget, exhausted, spentUsd }: WorkspaceUsage): Gauge | undefined => {
  const cap = budget?.monthlyUsdCap ?? null;
  if (cap === null) return undefined;
  const share = cap === 0 ? 1 : spentUsd / cap;
  const percent = inPercent(Math.min(1, share));
  const tone = exhausted || share >= 1 ? "over" : share >= NEAR ? "near" : "ok";
  return {
    percent: tone === "over" ? 100 : percent,
    tone,
    text: `${dollars(spentUsd)} of ${dollars(cap)}`,
    said: cap === 0 ? "The monthly budget is $0.00, so nothing may be spent" : `${tone === "over" ? Math.max(100, Math.round(share * 100)) : percent}% of the monthly budget is spent`,
  };
};

/** How many of its runs are running against how many may at once, or undefined where any number may. */
export const runningGauge = ({ budget, runningRuns }: WorkspaceUsage): Gauge | undefined => {
  const cap = budget?.maxConcurrentRuns ?? null;
  if (cap === null) return undefined;
  const full = runningRuns >= cap;
  return {
    percent: inPercent(Math.min(1, runningRuns / cap)),
    tone: full ? "near" : "ok",
    text: `${fmtNumber(runningRuns)} of ${fmtNumber(cap)} running`,
    said: full ? "As many runs are running as may at once" : `${fmtNumber(runningRuns)} of the ${fmtNumber(cap)} ${cap === 1 ? "run" : "runs"} that may run at once ${runningRuns === 1 ? "is" : "are"} running`,
  };
};

/** The first day of the month that follows, as the calendar of UTC names it: "1 January". */
export const nextMonth = ({ period }: WorkspaceUsage): string => {
  const begins = new Date(period.end);
  return Number.isNaN(begins.getTime()) ? "the next month" : `${begins.getUTCDate()} ${MONTHS[begins.getUTCMonth()] ?? ""}`.trim();
};

/** What keeps a workspace from running, or soon will. */
export interface Standing {
  /** In a word or two, beside its name. */
  readonly badge: string;
  readonly tone: Exclude<Tone, "ok">;
  /** In full, under it. */
  readonly text: string;
}

const REFUSED = "Whatever would start a run for it is refused with 402 (budget_exceeded), and its queued runs wait.";

/** The one thing that most stands in the way of the runs of a workspace, or undefined when nothing does. */
export const standingOf = (usage: WorkspaceUsage): Standing | undefined => {
  const { budget, exhausted, spentUsd } = usage;
  if (budget === null) return undefined;
  const { monthlyUsdCap: monthly, perRunUsdCap: perRun } = budget;
  if (exhausted && monthly === 0) return { badge: "Blocked", tone: "over", text: `Its monthly budget is $0.00, so nothing is started for it until the budget is raised. ${REFUSED}` };
  if (exhausted && monthly !== null) {
    return {
      badge: "Month spent",
      tone: "over",
      text: `It has spent ${dollars(spentUsd)} of its monthly budget of ${dollars(monthly)}. Nothing more is started for it until the budget is raised or the next month (UTC) begins, on ${nextMonth(usage)}. ${REFUSED}`,
    };
  }
  if (perRun === 0) return { badge: "Blocked", tone: "over", text: "A run of it may cost $0.00, so none of its steps begins until that limit is raised or taken off." };
  if (runningGauge(usage)?.tone === "near") return { badge: "At its limit", tone: "near", text: "As many of its runs are running as may at once. The others wait in their queues." };
  if (spendGauge(usage)?.tone === "near" && monthly !== null) {
    return { badge: "Nearly spent", tone: "near", text: `${dollars(Math.max(0, monthly - spentUsd))} is left of this month's budget. Once it is spent, nothing more is started for it.` };
  }
  return undefined;
};

/** The limits of a budget in a few words, for where there is no room for more: "$50.00 a month, $2.00 a run, 3 at once". */
export const limitsInWords = ({ monthlyUsdCap, perRunUsdCap, maxConcurrentRuns }: Pick<WorkspaceBudget, "monthlyUsdCap" | "perRunUsdCap" | "maxConcurrentRuns">): string =>
  [
    monthlyUsdCap === null ? null : `${dollars(monthlyUsdCap)} a month`,
    perRunUsdCap === null ? null : `${dollars(perRunUsdCap)} a run`,
    maxConcurrentRuns === null ? null : `${fmtNumber(maxConcurrentRuns)} at once`,
  ]
    .filter((limit) => limit !== null)
    .join(", ");
