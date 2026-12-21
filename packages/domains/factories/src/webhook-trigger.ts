import { readJsonPath, type JsonVal } from "./transitions";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookFilterRule, WebhookPayloadMapEntry } from "./webhook-trigger-schema";

/**
 * Constant-time HMAC-SHA256 webhook signature verification.
 * Accepts GitHub/Stripe-style "sha256=<hex>" as well as raw hex digests.
 */
export const verifyWebhookHmacSha256 = (
  rawBody: string,
  secret: string,
  signatureHeader: string | undefined,
): boolean => {
  if (!signatureHeader || !secret) return false;
  const cleaned = signatureHeader.trim().replace(/^sha256=/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(cleaned)) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(cleaned.toLowerCase(), "utf8");
  const b = Buffer.from(expected.toLowerCase(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
};

export const signWebhookPayload = (rawBody: string, secret: string): string =>
  `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;

export const matchesWebhookFilters = (
  payload: Readonly<Record<string, JsonVal>>,
  rules: ReadonlyArray<WebhookFilterRule>,
): { readonly matched: boolean; readonly failedRule?: string } => {
  for (const rule of rules) {
    const actual = readJsonPath(payload, rule.path);
    if (rule.op === "exists") {
      if (actual === undefined || actual === null) {
        return { matched: false, failedRule: `${rule.path} exists` };
      }
      continue;
    }
    if (rule.op === "eq") {
      if (actual !== rule.value) {
        return { matched: false, failedRule: `${rule.path} == ${String(rule.value)}` };
      }
      continue;
    }
    if (rule.op === "neq") {
      if (actual === rule.value) {
        return { matched: false, failedRule: `${rule.path} != ${String(rule.value)}` };
      }
      continue;
    }
    if (rule.op === "in") {
      const list = Array.isArray(rule.value) ? rule.value : [];
      if (!list.includes(String(actual ?? ""))) {
        return { matched: false, failedRule: `${rule.path} in [${list.join(",")}]` };
      }
      continue;
    }
    if (rule.op === "contains") {
      if (!String(actual ?? "").includes(String(rule.value ?? ""))) {
        return { matched: false, failedRule: `${rule.path} contains ${String(rule.value)}` };
      }
    }
  }
  return { matched: true };
};

export const mapWebhookToFactoryPayload = (
  rawPayload: Readonly<Record<string, JsonVal>>,
  entries: ReadonlyArray<WebhookPayloadMapEntry>,
): Readonly<Record<string, JsonVal>> => {
  if (entries.length === 0) return rawPayload;
  const out: Record<string, JsonVal> = {};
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
