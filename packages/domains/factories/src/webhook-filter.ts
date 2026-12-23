/** Which calls a webhook's filter lets through, and why it leaves one out: effect only, so that a page can say so before a call is made. */
import type { Schema } from "effect";
import { readJsonPath } from "./json-path";
import type { WebhookFilterRule } from "./webhook-trigger-schema";

/** The most characters of a delivery's value that are told. */
const TOLD_LENGTH = 80;

/** What a delivery has at a path, as its JSON says it. */
const told = (value: Schema.Json): string => {
  const text = JSON.stringify(value);
  return text.length > TOLD_LENGTH ? `${text.slice(0, TOLD_LENGTH - 1)}…` : text;
};

/** Whether a delivery has the value of a rule. A form gives every value as text, so "42" stands for the number too, and "true" for true. */
const isValue = (actual: Schema.Json | undefined, wanted: WebhookFilterRule["value"]): boolean =>
  actual === wanted || (typeof wanted === "string" && (typeof actual === "number" || typeof actual === "boolean") && String(actual) === wanted);

/** Why a rule leaves a delivery out, or undefined when it lets it through. */
const objection = (payload: Readonly<Record<string, Schema.Json>>, { path, op, value }: WebhookFilterRule): string | undefined => {
  const actual = readJsonPath(payload, path) ?? null;
  const missing = `${path} is missing`;
  switch (op) {
    case "exists":
      return actual === null ? missing : undefined;
    case "eq":
      return isValue(actual, value) ? undefined : actual === null ? missing : `${path} is ${told(actual)}, not ${told(value ?? null)}`;
    case "neq":
      return isValue(actual, value) ? `${path} is ${told(actual)}` : undefined;
    case "in": {
      const list = Array.isArray(value) ? value : [];
      if (list.includes(String(actual ?? ""))) return undefined;
      return actual === null ? missing : `${path} is ${told(actual)}, none of ${list.map(told).join(", ")}`;
    }
    case "contains":
      if (String(actual ?? "").includes(String(value ?? ""))) return undefined;
      return actual === null ? missing : `${path} is ${told(actual)}, without ${told(value ?? null)}`;
  }
};

/** Whether a delivery passes every rule, or why the first of them that it does not pass leaves it out. */
export const matchesWebhookFilters = (
  payload: Readonly<Record<string, Schema.Json>>,
  rules: ReadonlyArray<WebhookFilterRule>,
): { readonly matched: boolean; readonly because?: string } => {
  for (const rule of rules) {
    const because = objection(payload, rule);
    if (because !== undefined) return { matched: false, because };
  }
  return { matched: true };
};
