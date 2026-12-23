/** What the form of a webhook holds: what a saved one fills it in with, what has to be put right in it, and what is sent. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { isHeaderName } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import type { FactoryRow, WebhookTriggerView } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";
import { ANY_ARM, DEFAULT_QUEUE } from "./run-target";

const RuleSchema = cp.webhooks.listWebhooks.output.fields.triggers.value.fields.filterRules.value;
type Rule = typeof RuleSchema.Type;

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
  queueId: Schema.String,
  armId: Schema.String,
  signatureHeader: Schema.String,
  idempotencyHeader: Schema.String,
});
export type WebhookDraft = typeof WebhookDraftSchema.Type;

/** The headers of a sender that has none of its own. */
export const HEADERS = { signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id" } as const;

export const newWebhookDraft: WebhookDraft = { factoryId: "", name: null, conditions: [], queueId: DEFAULT_QUEUE, armId: ANY_ARM, ...HEADERS };

const textOf = (value: Rule["value"]): string => (typeof value === "object" ? value.join(", ") : String(value ?? ""));

export const webhookDraftOf = ({ factoryId, name, filterRules, queueId, armId, signatureHeader, idempotencyHeader }: WebhookTriggerView): WebhookDraft => ({
  factoryId,
  name,
  conditions: filterRules.map((rule) => ({ path: rule.path, op: rule.op, value: textOf(rule.value), saved: rule })),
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

/** What a condition still needs, or undefined. */
export const whatConditionLacks = (condition: Condition): string | undefined => {
  if (unchanged(condition) !== undefined) return undefined;
  const { op } = condition;
  const path = condition.path.trim();
  const isEmpty = op !== "exists" && listOf(condition.value).length === 0;
  if (path === "") return isEmpty ? "Fill in the condition, or remove it" : "Say which part of the call the condition looks at";
  if (path.split(".").includes("")) return `"${path}" has a dot too many`;
  return isEmpty ? `Say what "${path}" ${TESTS.find((test) => test.value === op)?.lacks}` : undefined;
};

/** What a webhook is made of, as it is sent. */
interface WebhookFields {
  readonly name: string;
  readonly factoryId: string;
  readonly queueId: string;
  readonly armId: string;
  readonly filterRules: ReadonlyArray<Rule>;
}

/** The same of one that is saved. */
export const webhookFieldsIn = ({ name, factoryId, queueId, armId, filterRules }: WebhookTriggerView): WebhookFields => ({ name, factoryId, queueId, armId, filterRules });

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

/** What is sent for a form as it is filled in, or what has to be put right in it first. The headers can only be named for a new one. */
export const readWebhookDraft = (
  draft: WebhookDraft,
  { factory, suggestedName }: { readonly factory: FactoryRow | undefined; readonly suggestedName: string },
): { readonly ok: true; readonly fields: WebhookFields; readonly headers: Headers } | Refusal => {
  const refuse = (about: Refusal["about"], message: string): Refusal => ({ ok: false, about, message });
  const factoryId = draft.factoryId || factory?.id;
  if (factoryId === undefined) return refuse("factory", "There is no factory to run yet");
  const lacking = draft.conditions.map(whatConditionLacks).find((lacks) => lacks !== undefined);
  if (lacking !== undefined) return refuse("conditions", lacking);
  const wrong = whatHeadersLack(draft);
  if (wrong !== undefined) return refuse("rest", wrong);
  const { signatureHeader, idempotencyHeader } = headersOf(draft);
  return {
    ok: true,
    fields: { name: draft.name?.trim() || suggestedName, factoryId, queueId: draft.queueId, armId: draft.armId, filterRules: draft.conditions.map(ruleOf) },
    headers: {
      ...(signatureHeader === HEADERS.signatureHeader ? {} : { signatureHeader }),
      ...(idempotencyHeader === HEADERS.idempotencyHeader ? {} : { idempotencyHeader }),
    },
  };
};

/** What the part of the form that is folded away says, in one line. `armName` is the variant that was chosen, if one was. */
export const webhookRestInWords = (draft: WebhookDraft, { armName, isNew }: { readonly armName: string | undefined; readonly isNew: boolean }): string => {
  const headers = headersOf(draft);
  const set = [
    draft.queueId === DEFAULT_QUEUE ? [] : `in the queue "${draft.queueId}"`,
    armName === undefined ? [] : `with the variant "${armName}"`,
    isNew && (headers.signatureHeader !== HEADERS.signatureHeader || headers.idempotencyHeader !== HEADERS.idempotencyHeader) ? "with other headers" : [],
  ].flat();
  return set.length > 0 ? sentence(set.join(", ")) : isNew ? "Queue, variant, and the headers of a sender that has its own" : "Queue and variant";
};
