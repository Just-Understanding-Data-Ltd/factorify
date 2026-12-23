import { createHmac, timingSafeEqual } from "node:crypto";
import type { Schema } from "effect";
import { readJsonPath } from "./json-path";
import type { WebhookPayloadMapEntry } from "./webhook-trigger-schema";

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
