/** What the list says of a schedule: when it runs next, and how it went the last time. */
import { Array as Arr } from "effect";
import { fmtAgo, fmtDayAndTime, fmtFromNow } from "@wb/lib/format";
import { fieldLabel, missingIn, type StartField, startFieldsOf, startOf } from "@wb/lib/start-values";
import type { FactoryRow, WorkflowScheduleRow } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";

/** A line, and a smaller one under it. */
interface Said {
  readonly text: string;
  readonly detail?: string;
}

/** What to do about each obstacle with which it starts nothing at all. The others pass by themselves. */
const REMEDIES: Readonly<Partial<Record<NonNullable<WorkflowScheduleRow["obstacle"]>["kind"], string>>> = {
  timing: "Choose other times",
  factory: "Choose another factory",
  values: "Change the start values",
};

/** What somebody has to do before it can start anything, or undefined. */
export const remedyFor = ({ obstacle }: WorkflowScheduleRow): string | undefined => (obstacle ? REMEDIES[obstacle.kind] : undefined);

/** What its factory needs of each run that a schedule does not give, when that is what stands in its way. */
export const unmetNeeds = ({ obstacle, payload_json: values }: WorkflowScheduleRow, factory: FactoryRow | undefined): ReadonlyArray<StartField> =>
  obstacle?.kind === "values" ? missingIn(startOf(values), startFieldsOf(factory)) : [];

const listed = new Intl.ListFormat("en-GB");

/** What stands in its way, or undefined. The control plane names a value as the JSON does, and here it is called as its field is. */
export const obstacleInWords = (schedule: WorkflowScheduleRow, factory: FactoryRow | undefined): string | undefined => {
  const needs = unmetNeeds(schedule, factory);
  return needs.length === 0 ? schedule.obstacle?.message : `Its runs need a value for ${listed.format(needs.map((field) => `"${fieldLabel(field)}"`))}`;
};

const isDue = ({ next_run_at }: WorkflowScheduleRow, now: number): boolean => Date.parse(next_run_at) <= now;

/** "in 3 hours, today at 19:00", by the reader's own clock. */
export const nextInWords = (schedule: WorkflowScheduleRow, now: number): string =>
  isDue(schedule, now) ? "any moment now" : `${fmtFromNow(schedule.next_run_at, now)}, ${fmtDayAndTime(schedule.next_run_at, now)}`;

export const nextOf = (schedule: WorkflowScheduleRow, now: number): Said => {
  if (schedule.status === "paused") return { text: "Off" };
  if (remedyFor(schedule) !== undefined) return { text: "No next run" };
  if (isDue(schedule, now)) return { text: "Next run any moment now" };
  const here = fmtDayAndTime(schedule.next_run_at, now);
  const elsewhere = here !== fmtDayAndTime(schedule.next_run_at, now, schedule.timezone);
  return { text: `Next run ${fmtFromNow(schedule.next_run_at, now)}`, detail: `${sentence(here)}${elsewhere ? ", your time" : ""}` };
};

/** How something went. The first is what a person looks at first. */
const TONES = ["bad", "waits", "busy", "none", "good"] as const;
export type Tone = (typeof TONES)[number];

interface Outcome {
  /** After "Last run", and after a number of them where that reads otherwise. */
  readonly one: string;
  readonly many?: string;
  readonly tone: Tone;
}
const GOING: Outcome = { one: "is still going", many: "are still going", tone: "busy" };
const OUTCOMES: Readonly<Record<string, Outcome>> = {
  passed: { one: "passed", tone: "good" },
  failed: { one: "failed", tone: "bad" },
  timed_out: { one: "ran out of time", tone: "bad" },
  rejected: { one: "was rejected", many: "were rejected", tone: "bad" },
  "waiting-human-review": { one: "waits for your review", many: "wait for your review", tone: "waits" },
  paused: { one: "is paused", many: "are paused", tone: "waits" },
  running: GOING,
  sleeping: GOING,
  queued: { one: "is queued", many: "are queued", tone: "none" },
  cancelled: { one: "was cancelled", many: "were cancelled", tone: "none" },
  terminated: { one: "was stopped", many: "were stopped", tone: "none" },
};

const inWords = (alike: Arr.NonEmptyArray<Outcome>): string => {
  const [{ one, many = one }] = alike;
  return alike.length === 1 ? one : many;
};

/** How the runs that a schedule started last went, and which of them to look at. */
export const lastInWords = (schedule: WorkflowScheduleRow, now: number): Said & { readonly tone: Tone; readonly runId?: string } => {
  const { last_run_at: lastRunAt, last_run_id: lastRunId, lastRuns } = schedule;
  if (lastRunAt === null) return { text: "Not run yet", tone: "none" };
  const detail = fmtAgo(lastRunAt, now);
  if (lastRuns === undefined) return { text: "Last run", detail, tone: "none", ...(lastRunId === null ? {} : { runId: lastRunId }) };

  const runs = lastRuns.map(({ id, status }) => ({ id, ...(OUTCOMES[status] ?? { one: `is ${status}`, tone: "none" as const }) }));
  const [toLookAt] = TONES.flatMap((tone) => runs.filter((run) => run.tone === tone).slice(-1));
  if (toLookAt === undefined) return { text: "Last run", detail, tone: "none" };
  const [first, ...others] = Object.values(Arr.groupBy(runs, ({ one }) => one)).map((alike) => ({ count: alike.length, words: inWords(alike) }));
  const all = runs.length === 1 ? "Last run" : `Last ${runs.length} runs`;
  const text = others.length === 0 ? `${all} ${first?.words}` : `${all}: ${[first, ...others].map((group) => `${group?.count} ${group?.words}`).join(", ")}`;
  return { text, detail, tone: toLookAt.tone, runId: toLookAt.id };
};
