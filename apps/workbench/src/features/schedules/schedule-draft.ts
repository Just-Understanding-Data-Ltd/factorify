/** What the form of a schedule holds: what a saved one fills it in with, what has to be put right in it, and what is sent. */
import { counted, MAX_BATCH_SIZE, parseCronExpression } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { fieldLabel, missingIn, type StartField, startFieldsOf, startOf, StartValuesSchema, valuesIn, wrongIn } from "@wb/lib/start-values";
import type { FactoryRow, WorkflowScheduleRow } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";
import { ANY_ARM, DEFAULT_QUEUE } from "./run-target";
import { cronOf, type TimingChoice, TimingChoiceSchema, timingOf, whatTimingLacks } from "./timing-choice";

/** What a schedule does when it is due while the last run is still going. */
export const OVERLAPS = [
  { value: "skip", label: "Leave that time out" },
  { value: "buffer_one", label: "Wait, and start as soon as it has ended" },
  { value: "allow", label: "Start anyway, beside it" },
  { value: "cancel_other", label: "Stop it, and start the new one" },
] as const;
const OverlapSchema = Schema.Literals(OVERLAPS.map(({ value }) => value));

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

/** What a schedule is made of, as it is sent. */
interface ScheduleFields {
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

/** What has to be put right in a form. */
interface Refusal {
  readonly ok: false;
  /** Where the form says so itself: at a field, at one in the part that is folded away, or nowhere. */
  readonly saidAt: "field" | "fold" | "nowhere";
  readonly message: string;
}
const refuse = (saidAt: Refusal["saidAt"], message: string): Refusal => ({ ok: false, saidAt, message });

const listed = new Intl.ListFormat("en-GB");

/** What is wrong with the values that its runs start with, or undefined. What they cannot do without comes first, as it does in the form. */
const startRefusal = ({ start }: ScheduleDraft, factory: FactoryRow | undefined): Refusal | undefined => {
  const fields = startFieldsOf(factory);
  const missing = missingIn(start, fields);
  if (missing.length > 0) return refuse("nowhere", `Fill in ${listed.format(missing.map(fieldLabel))}`);
  if (valuesIn(start.text) === undefined) return refuse("fold", "Start values: the JSON has a mistake");
  // Shown as JSON, that has the last word, and what was half typed into a field is out of sight.
  const shown = fields.filter(({ isRequired }) => isRequired || start.way === "fields");
  const wrong = wrongIn(start, shown);
  const [field] = shown.filter(({ key }) => key in wrong);
  return field && refuse(field.isRequired ? "field" : "fold", `Start values: ${field.type === "json" ? "the JSON has a mistake in" : "give a number for"} ${fieldLabel(field)}`);
};

/** Whether the start values are as they were saved, for the same factory. The control plane takes those as they are, whatever the factory has come to need since. */
const keepsStart = ({ factoryId, start }: ScheduleDraft, saved: WorkflowScheduleRow | null): boolean =>
  saved !== null && factoryId === saved.factory_id && start.text === saved.payload_json && Object.keys(start.typed).length === 0;

/** What is sent for a form as it is filled in, or what has to be put right in it first. `saved` is the schedule that it changes. */
export const readDraft = (
  draft: ScheduleDraft,
  { factory, suggestedName, saved }: { readonly factory: FactoryRow | undefined; readonly suggestedName: string; readonly saved: WorkflowScheduleRow | null },
): { readonly ok: true; readonly fields: ScheduleFields } | Refusal => {
  const factoryId = draft.factoryId || factory?.id;
  if (factoryId === undefined) return refuse("nowhere", "There is no factory to run yet");
  const start = keepsStart(draft, saved) ? undefined : startRefusal(draft, factory);
  if (start !== undefined && start.saidAt !== "fold") return start;
  const cronExpr = cronOf(draft.timing);
  if (cronExpr === undefined) return refuse("field", whatTimingLacks(draft.timing) ?? "Choose when it runs");
  const times = parseCronExpression(cronExpr, draft.timezone);
  if (!times.ok) return refuse("field", times.message);
  const batchSize = batchOf(draft.batchSize);
  if (batchSize === undefined) return refuse("fold", `Runs each time: ${whatBatchLacks(draft.batchSize)}`);
  if (start !== undefined) return start;
  const { timezone, overlapPolicy, queueId, armId } = draft;
  return {
    ok: true,
    fields: { name: draft.name?.trim() || suggestedName, factoryId, cronExpr, timezone, batchSize, overlapPolicy, queueId, armId, payloadJson: draft.start.text.trim() || "{}" },
  };
};

const WHILE_GOING: Readonly<Record<ScheduleDraft["overlapPolicy"], (last: string, are: string) => string>> = {
  skip: (last, are) => `none while ${last} ${are} still going`,
  buffer_one: (last, are) => `waiting while ${last} ${are} still going`,
  allow: (last, are) => `also while ${last} ${are} still going`,
  cancel_other: (last, are) => `stopping ${last} if ${are === "is" ? "it is" : "they are"} still going`,
};

/** What the part of the form that is folded away says, in one line. `armName` is the arm that was chosen, if one was, and `fields` are those for the start values. */
export const restInWords = (draft: ScheduleDraft, { armName, fields }: { readonly armName: string | undefined; readonly fields: ReadonlyArray<StartField> }): string => {
  const batch = batchOf(draft.batchSize);
  const [last, are] = (batch ?? 1) > 1 ? ["the last ones", "are"] : ["the last one", "is"];
  const values = Object.keys(valuesIn(draft.start.text) ?? {}).filter((key) => !fields.some((field) => field.key === key && field.isRequired)).length;
  return sentence([
    batch === undefined ? [] : `${counted(batch, "run")} each time`,
    WHILE_GOING[draft.overlapPolicy](last, are),
    draft.queueId === DEFAULT_QUEUE ? [] : `in the queue "${draft.queueId}"`,
    armName === undefined ? [] : `with the arm "${armName}"`,
    values === 0 ? [] : `with ${counted(values, "start value")}`,
  ].flat().join(", "));
};
