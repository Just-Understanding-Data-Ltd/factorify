import { createHmac, timingSafeEqual } from "node:crypto";
import type { Schema } from "effect";
import { readJsonPath } from "./json-path";
import type { WebhookFilterRule, WebhookPayloadMapEntry } from "./webhook-trigger-schema";

const hmacHex = (text: string, secret: string): string => createHmac("sha256", secret).update(text, "utf8").digest("hex");

/** Whether a signature header, "sha256=<hex>" or the bare hex, is the body's HMAC-SHA256. Compared in constant time. */
export const verifyWebhookHmacSha256 = (
  rawBody: string,
  secret: string,
  signatureHeader: string | undefined,
): boolean => {
  if (!signatureHeader || !secret) return false;
  const cleaned = signatureHeader.trim().replace(/^sha256=/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(cleaned)) return false;
  return timingSafeEqual(Buffer.from(cleaned, "hex"), Buffer.from(hmacHex(rawBody, secret), "hex"));
};

export const signWebhookPayload = (rawBody: string, secret: string): string =>
  `sha256=${hmacHex(rawBody, secret)}`;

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

export const mapWebhookToFactoryPayload = (
  rawPayload: Readonly<Record<string, Schema.Json>>,
  entries: ReadonlyArray<WebhookPayloadMapEntry>,
): Readonly<Record<string, Schema.Json>> => {
  if (entries.length === 0) return rawPayload;
  const out: Record<string, Schema.Json> = {};
  for (const entry of entries) {
    const val = readJsonPath(rawPayload, entry.sourcePath);
    if (val !== undefined) {
      out[entry.targetField] = val;
    } else if (entry.fallback !== undefined) {
      out[entry.targetField] = entry.fallback;
    }
  }
  return out;
};
