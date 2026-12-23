import { describe, expect, it } from "vitest";
import type { Schema } from "effect";
import { readJsonPath } from "./json-path";
import {
  mapWebhookToFactoryPayload,
  matchesWebhookFilters,
  signWebhookPayload,
  verifyWebhookHmacSha256,
} from "./webhook-trigger";
import type { WebhookFilterRule } from "./webhook-trigger-schema";

describe("Signed Webhook Triggers", () => {
  it("verifies HMAC-SHA256 webhook signatures and maps typed payloads", () => {
    const parsed: Record<string, Schema.Json> = { data: { title: "Fix crash" } };
    const raw = JSON.stringify(parsed);
    const sig = signWebhookPayload(raw, "whsec_test_123");
    expect(verifyWebhookHmacSha256(raw, "whsec_test_123", sig)).toBe(true);
    expect(verifyWebhookHmacSha256(raw, "wrong_secret", sig)).toBe(false);
    expect(verifyWebhookHmacSha256(raw, "whsec_test_123", "sha256=deadbeef")).toBe(false);

    const mapped = mapWebhookToFactoryPayload(parsed, [
      { targetField: "topic", sourcePath: "data.title" },
      { targetField: "source", sourcePath: "missing.path", fallback: "webhook" },
    ]);
    expect(mapped).toEqual({ topic: "Fix crash", source: "webhook" });
  });

  // A delivery that a filter should have stopped starts a run, which costs money.
  it.each<[op: WebhookFilterRule["op"], lets: Omit<WebhookFilterRule, "op">, stops: Omit<WebhookFilterRule, "op">]>([
    ["eq", { path: "severity", value: "fatal" }, { path: "severity", value: "info" }],
    ["neq", { path: "severity", value: "info" }, { path: "severity", value: "fatal" }],
    ["in", { path: "severity", value: ["error", "fatal"] }, { path: "severity", value: ["error", "info"] }],
    ["contains", { path: "title", value: "crash" }, { path: "title", value: "typo" }],
    ["exists", { path: "title" }, { path: "body" }],
  ])("lets a delivery through when every filter matches: %s", (op, lets, stops) => {
    const payload = { severity: "fatal", title: "Fix the crash" };
    expect(matchesWebhookFilters(payload, [{ op, ...lets }]).matched).toBe(true);
    expect(matchesWebhookFilters(payload, [{ op, ...lets }, { op, ...stops }]).matched).toBe(false);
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
