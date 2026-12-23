import { describe, expect, it } from "vitest";
import type { Schema } from "effect";
import { readJsonPath } from "./json-path";
import {
  mapWebhookToFactoryPayload,
  matchesWebhookFilters,
  signWebhookPayload,
  verifyWebhookHmacSha256,
} from "./webhook-trigger";

describe("Signed Webhook Triggers", () => {
  it("verifies HMAC-SHA256 webhook signatures, evaluates filters, and maps typed payloads", () => {
    const parsed: Record<string, Schema.Json> = {
      event: "issue.created",
      severity: "fatal",
      data: { title: "Fix crash" },
    };
    const raw = JSON.stringify(parsed);
    const sig = signWebhookPayload(raw, "whsec_test_123");
    expect(verifyWebhookHmacSha256(raw, "whsec_test_123", sig)).toBe(true);
    expect(verifyWebhookHmacSha256(raw, "wrong_secret", sig)).toBe(false);
    expect(verifyWebhookHmacSha256(raw, "whsec_test_123", "sha256=deadbeef")).toBe(false);

    expect(
      matchesWebhookFilters(parsed, [
        { path: "event", op: "eq", value: "issue.created" },
        { path: "severity", op: "in", value: ["error", "fatal"] },
      ]).matched,
    ).toBe(true);
    expect(
      matchesWebhookFilters(parsed, [{ path: "severity", op: "eq", value: "info" }]).matched,
    ).toBe(false);

    const mapped = mapWebhookToFactoryPayload(parsed, [
      { targetField: "topic", sourcePath: "data.title" },
      { targetField: "source", sourcePath: "missing.path", fallback: "webhook" },
    ]);
    expect(mapped).toEqual({ topic: "Fix crash", source: "webhook" });
  });

  it("resolves payload paths through own JSON properties only", () => {
    const payload: Record<string, Schema.Json> = { labels: ["bug", "p1"], data: {} };
    expect(readJsonPath(payload, "labels.1")).toBe("p1");
    expect(readJsonPath(payload, "labels.length")).toBe(2);
    expect(readJsonPath(payload, "labels.01")).toBeUndefined();
    // Inherited members such as constructor must not count as payload fields.
    expect(readJsonPath(payload, "constructor")).toBeUndefined();
    expect(readJsonPath(payload, "data.toString")).toBeUndefined();
    expect(matchesWebhookFilters(payload, [{ path: "constructor", op: "exists" }]).matched).toBe(false);
    expect(
      mapWebhookToFactoryPayload(payload, [
        { targetField: "proto", sourcePath: "__proto__", fallback: "none" },
      ]),
    ).toEqual({ proto: "none" });
  });
});
