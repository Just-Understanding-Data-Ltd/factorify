/** What the form of a webhook holds: what a saved one fills it in with, what has to be put right in it, and what is sent. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { isHeaderName } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { fmtList } from "@wb/lib/format";
import { fieldLabel } from "@wb/lib/start-values";
import type { FactoryRow, WebhookTriggerView } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";
import { ANY_ARM, DEFAULT_QUEUE } from "./run-target";

const { filterRules: RulesSchema, payloadMap: PayloadMapSchema } = cp.webhooks.listWebhooks.output.fields.triggers.value.fields;
const RuleSchema = RulesSchema.value;
type Rule = typeof RuleSchema.Type;
type PayloadMap = typeof PayloadMapSchema.Type;

/** What a condition can ask of a part of a call, and what is said while it is not known what of it. */
export const TESTS = [
  { value: "eq", label: "is", lacks: "has to be" },
  { value: "neq", label: "is not", lacks: "must not be" },
  { value: "in", label: "is one of", lacks: "has to be" },
  { value: "contains", label: "contains", lacks: "has to contain" },
  { value: "exists", label: "is there", lacks: "" },
] as const satisfies ReadonlyArray<{ readonly value: Rule["op"]; readonly label: string; readonly lacks: string }>;

/** One rule of the filter, as it is typed. */
const ConditionSchema = Schema.Struct({
  path: Schema.String,
  op: RuleSchema.fields.op,
  /** For "is one of" the values with commas between them. */
  value: Schema.String,
  /** The saved rule that it shows, which is sent as it was while nothing of it is changed. */
  saved: Schema.NullOr(RuleSchema),
});
export type Condition = typeof ConditionSchema.Type;

export const newCondition: Condition = { path: "", op: "eq", value: "", saved: null };

export const WebhookDraftSchema = Schema.Struct({
  /** Empty until one is picked, which means the first. */
  factoryId: Schema.String,
  /** Null until one is typed: then it is the one that is suggested. */
  name: Schema.NullOr(Schema.String),
  /** All of them have to hold for a call to start a run. */
  conditions: Schema.Array(ConditionSchema),
  /** Which part of a call is given to a run as what, as it was saved. Empty when the whole call is given. */
  payloadMap: PayloadMapSchema,
  /** The parts that were typed since, each by the name of what it is given as. */
  places: Schema.Record(Schema.String, Schema.String),
  queueId: Schema.String,
  armId: Schema.String,
  signatureHeader: Schema.String,
  idempotencyHeader: Schema.String,
});
export type WebhookDraft = typeof WebhookDraftSchema.Type;

/** The headers of a sender that has none of its own. */
export const HEADERS = { signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id" } as const;

export const newWebhookDraft: WebhookDraft = { factoryId: "", name: null, conditions: [], payloadMap: [], places: {}, queueId: DEFAULT_QUEUE, armId: ANY_ARM, ...HEADERS };

const textOf = (value: Rule["value"]): string => (typeof value === "object" ? value.join(", ") : String(value ?? ""));

export const webhookDraftOf = ({ factoryId, name, filterRules, payloadMap, queueId, armId, signatureHeader, idempotencyHeader }: WebhookTriggerView): WebhookDraft => ({
  factoryId,
  name,
  conditions: filterRules.map((rule) => ({ path: rule.path, op: rule.op, value: textOf(rule.value), saved: rule })),
  payloadMap,
  places: {},
  queueId,
  armId,
  signatureHeader,
  idempotencyHeader,
});

const listOf = (value: string): ReadonlyArray<string> => value.split(",").map((one) => one.trim()).filter((one) => one !== "");

/** The saved rule of a condition, while it still says the same. */
const unchanged = ({ path, op, value, saved }: Condition): Rule | undefined =>
  saved !== null && saved.path === path && saved.op === op && textOf(saved.value) === value ? saved : undefined;

const ruleOf = (condition: Condition): Rule => {
  const { op, value } = condition;
  const path = condition.path.trim();
  return unchanged(condition) ?? (op === "exists" ? { path, op } : { path, op, value: op === "in" ? listOf(value) : value.trim() });
};

const whatPathLacks = (path: string): string | undefined => (path.split(".").includes("") ? `"${path}" has a dot too many` : undefined);

/** What a condition still needs, or undefined. */
export const whatConditionLacks = (condition: Condition): string | undefined => {
  if (unchanged(condition) !== undefined) return undefined;
  const { op } = condition;
  const path = condition.path.trim();
  const isEmpty = op !== "exists" && listOf(condition.value).length === 0;
  if (path === "") return isEmpty ? "Fill in the condition, or remove it" : "Say which part of the call the condition looks at";
  return whatPathLacks(path) ?? (isEmpty ? `Say what "${path}" ${TESTS.find((test) => test.value === op)?.lacks}` : undefined);
};

/** Something that a run is given from a call, and which part of the call it is. */
export interface Place {
  readonly key: string;
  readonly label: string;
  /** What it is for, as far as the workflow says. */
  readonly about: string | undefined;
  /** Whether a run cannot do without it. */
  readonly isNeeded: boolean;
  /** Empty when nothing is read for it. */
  readonly path: string;
  /** What a run is given when a call does not have it. */
  readonly fallback: PayloadMap[number]["fallback"];
}

/** All that a run of the factory can be given from a call, and what else the webhook reads. While the whole call is given, each has its own name there. */
export const placesOf = ({ payloadMap, places }: WebhookDraft, factory: FactoryRow | undefined): ReadonlyArray<Place> => {
  const fields = (factory?.inputFields ?? []).map((field) => ({ key: field.key, label: fieldLabel(field), about: field.description, isNeeded: field.isRequired }));
  const others = new Set(payloadMap.map(({ targetField }) => targetField).filter((key) => !fields.some((field) => field.key === key)));
  return [...fields, ...[...others].map((key) => ({ key, label: key, about: undefined, isNeeded: false }))].map((each) => {
    const entry = payloadMap.find(({ targetField }) => targetField === each.key);
    return { ...each, path: places[each.key] ?? entry?.sourcePath ?? (payloadMap.length === 0 ? each.key : ""), fallback: entry?.fallback };
  });
};

const whatPlacesLack = (places: ReadonlyArray<Place>): string | undefined => {
  const nowhere = places.find(({ isNeeded, path, fallback }) => isNeeded && fallback === undefined && path.trim() === "");
  if (nowhere !== undefined) return `Say where a call has "${nowhere.label}"`;
  return places.map(({ path }) => path.trim()).filter((path) => path !== "").map(whatPathLacks).find((lacks) => lacks !== undefined);
};

/** Whether what a call gives its runs is as it was saved, which can stay even if every call is refused because of it. */
const keepsPlaces = ({ factoryId, places }: WebhookDraft, saved: WebhookTriggerView | null): boolean => saved?.factoryId === factoryId && Object.keys(places).length === 0;

/** What of a call is given to a run, as it is sent: what was saved with the places that were typed, or nothing when the whole call will do. */
const payloadMapOf = (draft: WebhookDraft, places: ReadonlyArray<Place>): PayloadMap => {
  const was = draft.payloadMap;
  const kept = was.map((entry) => ({ ...entry, sourcePath: draft.places[entry.targetField]?.trim() ?? entry.sourcePath }));
  const added = places.filter(({ key }) => !was.some(({ targetField }) => targetField === key)).map(({ key, path }) => ({ targetField: key, sourcePath: path.trim() }));
  if (was.length === 0 && added.every(({ targetField, sourcePath }) => targetField === sourcePath)) return was;
  return [...kept, ...added].filter((entry) => entry.sourcePath !== "" || "fallback" in entry);
};

/** What a webhook is made of, as it is sent. */
interface WebhookFields {
  readonly name: string;
  readonly factoryId: string;
  readonly queueId: string;
  readonly armId: string;
  readonly filterRules: ReadonlyArray<Rule>;
  readonly payloadMap: PayloadMap;
}

/** The same of one that is saved. */
export const webhookFieldsIn = ({ name, factoryId, queueId, armId, filterRules, payloadMap }: WebhookTriggerView): WebhookFields => ({ name, factoryId, queueId, armId, filterRules, payloadMap });

type Headers = { readonly [Name in keyof typeof HEADERS]?: string };

const headersOf = ({ signatureHeader, idempotencyHeader }: WebhookDraft) => ({
  signatureHeader: signatureHeader.trim().toLowerCase() || HEADERS.signatureHeader,
  idempotencyHeader: idempotencyHeader.trim().toLowerCase() || HEADERS.idempotencyHeader,
});

const whatHeadersLack = (draft: WebhookDraft): string | undefined => {
  const headers = headersOf(draft);
  const wrong = [headers.signatureHeader, headers.idempotencyHeader].find((name) => !isHeaderName(name));
  if (wrong !== undefined) return `"${wrong}" cannot be the name of a header`;
  return headers.signatureHeader === headers.idempotencyHeader ? "The signature and the number of a call need two different headers" : undefined;
};

/** What has to be put right in a form, and in which part of it. */
interface Refusal {
  readonly ok: false;
  readonly about: "factory" | "conditions" | "rest";
  readonly message: string;
}

/** What is sent for a form as it is filled in, or what has to be put right in it first. `saved` is the webhook that it changes. The headers can only be named for a new one. */
export const readWebhookDraft = (
  draft: WebhookDraft,
  { factory, suggestedName, saved }: { readonly factory: FactoryRow | undefined; readonly suggestedName: string; readonly saved: WebhookTriggerView | null },
): { readonly ok: true; readonly fields: WebhookFields; readonly headers: Headers } | Refusal => {
  const refuse = (about: Refusal["about"], message: string): Refusal => ({ ok: false, about, message });
  const factoryId = draft.factoryId || factory?.id;
  if (factoryId === undefined) return refuse("factory", "There is no factory to run yet");
  const lacking = draft.conditions.map(whatConditionLacks).find((lacks) => lacks !== undefined);
  if (lacking !== undefined) return refuse("conditions", lacking);
  const places = placesOf(draft, factory);
  const wrong = (keepsPlaces(draft, saved) ? undefined : whatPlacesLack(places)) ?? whatHeadersLack(draft);
  if (wrong !== undefined) return refuse("rest", wrong);
  const { signatureHeader, idempotencyHeader } = headersOf(draft);
  return {
    ok: true,
    fields: { name: draft.name?.trim() || suggestedName, factoryId, queueId: draft.queueId, armId: draft.armId, filterRules: draft.conditions.map(ruleOf), payloadMap: payloadMapOf(draft, places) },
    headers: {
      ...(signatureHeader === HEADERS.signatureHeader ? {} : { signatureHeader }),
      ...(idempotencyHeader === HEADERS.idempotencyHeader ? {} : { idempotencyHeader }),
    },
  };
};

/** What the part of the form that is folded away says, in one line. `armName` is the arm that was chosen, if one was. */
export const webhookRestInWords = (
  draft: WebhookDraft,
  { armName, isNew, factory }: { readonly armName: string | undefined; readonly isNew: boolean; readonly factory: FactoryRow | undefined },
): string => {
  const headers = headersOf(draft);
  const others = placesOf(draft, factory).filter(({ isNeeded }) => !isNeeded);
  const set = [
    draft.queueId === DEFAULT_QUEUE ? [] : `in the queue "${draft.queueId}"`,
    armName === undefined ? [] : `with the arm "${armName}"`,
    others.flatMap(({ key, label, path }) => (path.trim() === "" || path.trim() === key ? [] : [`with "${label}" from ${path.trim()}`])),
    isNew && (headers.signatureHeader !== HEADERS.signatureHeader || headers.idempotencyHeader !== HEADERS.idempotencyHeader) ? "with other headers" : [],
  ].flat();
  const parts = ["queue", "arm", ...(others.length > 0 ? ["what else a call can give"] : []), ...(isNew ? ["the headers of a sender that has its own"] : [])];
  return sentence(set.length > 0 ? set.join(", ") : fmtList(parts));
};
