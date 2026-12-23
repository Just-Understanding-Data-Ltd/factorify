import { describe, expect, it } from "vitest";
import type { Schema } from "effect";
import { readJsonPath } from "./json-path";
import { matchesWebhookFilters } from "./webhook-filter";
import { mapWebhookToFactoryPayload, signWebhookPayload, verifyWebhookHmacSha256 } from "./webhook-trigger";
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

  // A form sends what a person typed as text, and a sender may well send a number or true.
  it("takes a number, true and false for the text that says so", () => {
    const payload = { count: 42, live: true, label: "42" };
    const matches = (path: string, op: "eq" | "neq", value: string | number | boolean) => matchesWebhookFilters(payload, [{ path, op, value }]).matched;
    expect([matches("count", "eq", "42"), matches("live", "eq", "true"), matches("label", "eq", "42"), matches("count", "eq", 42)]).toEqual([true, true, true, true]);
    expect([matches("count", "neq", "42"), matches("live", "neq", "true")]).toEqual([false, false]);
    expect([matches("count", "eq", "43"), matches("live", "eq", "false"), matches("missing", "eq", "undefined")]).toEqual([false, false, false]);
    // Whoever gives a number means a number.
    expect(matches("label", "eq", 42)).toBe(false);
  });

  it("says in words why it leaves a delivery out", () => {
    const payload = { event: "post.draft", title: "Quadratic equations", count: 3, note: null, body: "x".repeat(200) };
    const why = (rule: WebhookFilterRule) => matchesWebhookFilters(payload, [rule]).because;
    expect(why({ path: "event", op: "eq", value: "post.published" })).toBe('event is "post.draft", not "post.published"');
    expect(why({ path: "count", op: "eq", value: "4" })).toBe('count is 3, not "4"');
    expect(why({ path: "event", op: "neq", value: "post.draft" })).toBe('event is "post.draft"');
    expect(why({ path: "event", op: "in", value: ["a", "b"] })).toBe('event is "post.draft", none of "a", "b"');
    expect(why({ path: "title", op: "contains", value: "tea" })).toBe('title is "Quadratic equations", without "tea"');
    for (const path of ["data.title", "note"]) {
      expect(why({ path, op: "exists" })).toBe(`${path} is missing`);
      expect(why({ path, op: "eq", value: "tea" })).toBe(`${path} is missing`);
    }
    expect(why({ path: "body", op: "eq", value: "tea" })).toBe(`body is "${"x".repeat(78)}…, not "tea"`);
    expect(why({ path: "event", op: "eq", value: "post.draft" })).toBeUndefined();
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
