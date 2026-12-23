/** What the form of a schedule holds: what a saved one fills it in with, what has to be put right in it, and what is sent. */
import { counted, MAX_BATCH_SIZE, parseCronExpression } from "@factorify/application/control-plane/schemas";
import { Schema, Struct } from "effect";
import { capitalised } from "@wb/lib/format";
import type { FactoryRow, WorkflowScheduleRow } from "@wb/lib/types";
import { fieldLabel, type StartValues, startOf, StartValuesSchema, valuesIn, wrongIn } from "./start-values";
import { cronOf, type TimingChoice, TimingChoiceSchema, timingOf, whatTimingLacks } from "./timing-choice";

/** What a schedule does when it is due while the last run is still going. */
export const OVERLAPS = [
  { value: "skip", label: "Leave that time out" },
  { value: "buffer_one", label: "Wait, and start as soon as it has ended" },
  { value: "allow", label: "Start anyway, beside it" },
  { value: "cancel_other", label: "Stop it, and start the new one" },
] as const;
export const OverlapSchema = Schema.Literals(OVERLAPS.map(({ value }) => value));

/** The queue and the variant of a schedule for which nobody chose one. */
export const DEFAULT_QUEUE = "default";
export const ANY_ARM = "auto";

export const ScheduleDraftSchema = Schema.Struct({
  /** Empty until one is picked, which means the first. */
  factoryId: Schema.String,
  /** Null until one is typed: then it is the one that is suggested. */
  name: Schema.NullOr(Schema.String),
  timing: TimingChoiceSchema,
  timezone: Schema.String,
  batchSize: Schema.String,
  overlapPolicy: OverlapSchema,
  queueId: Schema.String,
  armId: Schema.String,
  start: StartValuesSchema,
});
export type ScheduleDraft = typeof ScheduleDraftSchema.Type;

export const newDraft = (timing: TimingChoice, timezone: string): ScheduleDraft => ({
  factoryId: "",
  name: null,
  timing,
  timezone,
  batchSize: "1",
  overlapPolicy: "skip",
  queueId: DEFAULT_QUEUE,
  armId: ANY_ARM,
  start: startOf("{}"),
});

export const draftOf = (saved: WorkflowScheduleRow): ScheduleDraft => ({
  factoryId: saved.factory_id,
  name: saved.name,
  timing: timingOf(saved.cron_expr),
  timezone: saved.timezone,
  batchSize: String(saved.batch_size),
  overlapPolicy: saved.overlap_policy,
  queueId: saved.queue_id,
  armId: saved.arm_id,
  start: startOf(saved.payload_json),
});

/** For another factory, which has other variants. */
export const withFactory = (draft: ScheduleDraft, factoryId: string, saved: WorkflowScheduleRow | null): ScheduleDraft => ({
  ...draft,
  factoryId,
  armId: saved?.factory_id === factoryId ? saved.arm_id : ANY_ARM,
});

const alike = (name: string): string => name.trim().toLowerCase();
export const isTaken = (name: string, taken: ReadonlyArray<string>): boolean => taken.some((other) => alike(other) === alike(name));

/** The name, or the first of "name 2", "name 3" and so on that no other has. */
export const freeName = (name: string, taken: ReadonlyArray<string>): string =>
  [name, ...taken.map((_, index) => `${name} ${index + 2}`)].find((free) => !isTaken(free, taken)) ?? name;

/** What a schedule is made of, as it is sent. */
export interface ScheduleFields {
  readonly name: string;
  readonly factoryId: string;
  readonly cronExpr: string;
  readonly timezone: string;
  readonly batchSize: number;
  readonly overlapPolicy: ScheduleDraft["overlapPolicy"];
  readonly queueId: string;
  readonly armId: string;
  readonly payloadJson: string;
}

/** The same of one that is saved. */
export const fieldsIn = (saved: WorkflowScheduleRow): ScheduleFields => ({
  name: saved.name,
  factoryId: saved.factory_id,
  cronExpr: saved.cron_expr,
  timezone: saved.timezone,
  batchSize: saved.batch_size,
  overlapPolicy: saved.overlap_policy,
  queueId: saved.queue_id,
  armId: saved.arm_id,
  payloadJson: saved.payload_json,
});

const batchOf = (text: string): number | undefined => {
  const size = /^\s*\d+\s*$/.test(text) ? Number(text) : 0;
  return size >= 1 && size <= MAX_BATCH_SIZE ? size : undefined;
};

/** What is wrong with the number of runs, or undefined. */
export const whatBatchLacks = (text: string): string | undefined => (batchOf(text) === undefined ? `give a whole number from 1 to ${MAX_BATCH_SIZE}` : undefined);

const whatStartLacks = (start: StartValues, fields: FactoryRow["payloadFields"]): string | undefined => {
  if (valuesIn(start.text) === undefined) return "the JSON has a mistake";
  const wrong = wrongIn(start, fields);
  const field = fields.find(({ key }) => key in wrong);
  return field && `give a number for ${fieldLabel(field)}`;
};

/** What has to be put right in a form, and in which part of it. */
interface Refusal {
  readonly ok: false;
  readonly about: "factory" | "when" | "rest";
  readonly message: string;
}

/** What is sent for a form as it is filled in, or what has to be put right in it first. */
export const readDraft = (
  draft: ScheduleDraft,
  { factory, suggestedName }: { readonly factory: FactoryRow | undefined; readonly suggestedName: string },
): { readonly ok: true; readonly fields: ScheduleFields } | Refusal => {
  const refuse = (about: Refusal["about"], message: string): Refusal => ({ ok: false, about, message });
  const factoryId = draft.factoryId || factory?.id;
  if (factoryId === undefined) return refuse("factory", "There is no factory to run yet");
  const cronExpr = cronOf(draft.timing);
  if (cronExpr === undefined) return refuse("when", whatTimingLacks(draft.timing) ?? "Choose when it runs");
  const times = parseCronExpression(cronExpr, draft.timezone);
  if (!times.ok) return refuse("when", times.message);
  const batchSize = batchOf(draft.batchSize);
  if (batchSize === undefined) return refuse("rest", `Runs each time: ${whatBatchLacks(draft.batchSize)}`);
  const start = whatStartLacks(draft.start, factory?.payloadFields ?? []);
  if (start !== undefined) return refuse("rest", `Start values: ${start}`);
  const { timezone, overlapPolicy, queueId, armId } = draft;
  return {
    ok: true,
    fields: { name: draft.name?.trim() || suggestedName, factoryId, cronExpr, timezone, batchSize, overlapPolicy, queueId, armId, payloadJson: draft.start.text.trim() || "{}" },
  };
};

/** The fields that are not as they were. */
export const changesIn = (was: ScheduleFields, now: ScheduleFields): Partial<ScheduleFields> =>
  Struct.omit(now, Struct.keys(now).filter((key) => was[key] === now[key]));

const WHILE_GOING: Readonly<Record<ScheduleDraft["overlapPolicy"], (last: string, are: string) => string>> = {
  skip: (last, are) => `none while ${last} ${are} still going`,
  buffer_one: (last, are) => `waiting while ${last} ${are} still going`,
  allow: (last, are) => `also while ${last} ${are} still going`,
  cancel_other: (last, are) => `stopping ${last} if ${are === "is" ? "it is" : "they are"} still going`,
};

/** What the part of the form that is folded away says, in one line. `armName` is the variant that was chosen, if one was. */
export const restInWords = (draft: ScheduleDraft, armName: string | undefined): string => {
  const batch = batchOf(draft.batchSize);
  const [last, are] = (batch ?? 1) > 1 ? ["the last ones", "are"] : ["the last one", "is"];
  const values = Object.keys(valuesIn(draft.start.text) ?? {}).length;
  return capitalised([
    batch === undefined ? [] : `${counted(batch, "run")} each time`,
    WHILE_GOING[draft.overlapPolicy](last, are),
    draft.queueId === DEFAULT_QUEUE ? [] : `in the queue "${draft.queueId}"`,
    armName === undefined ? [] : `with the variant "${armName}"`,
    values === 0 ? [] : `with ${counted(values, "start value")}`,
  ].flat().join(", "));
};
