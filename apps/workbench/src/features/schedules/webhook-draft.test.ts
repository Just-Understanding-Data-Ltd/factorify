import { describe, expect, it } from "vitest";
import type { WebhookTriggerView } from "../../lib/types";
import { factories } from "../../testing/fixtures";
import { changesIn } from "./run-target";
import { type Condition, newCondition, newWebhookDraft, readWebhookDraft, type WebhookDraft, webhookDraftOf, webhookFieldsIn, webhookRestInWords } from "./webhook-draft";

const at = "2026-12-21T07:00:00.000Z";
const saved: WebhookTriggerView = {
  id: "wh-1", name: "Site", factoryId: "articles", queueId: "slow", armId: "arm-2", secretHint: "whse••••85bb", signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id",
  filterRules: [
    { path: "event", op: "in", value: ["post, published", "post.changed"] },
    { path: "count", op: "eq", value: 3 },
    { path: "title", op: "exists" },
  ],
  payloadMap: [], enabled: true, totalDeliveries: 4, matchedDeliveries: 2, lastDeliveryAt: null, ingestPath: "/v1/webhooks/wh-1/ingest", createdAt: at, updatedAt: at,
};
const [articles] = factories;

const read = (draft: WebhookDraft) => readWebhookDraft(draft, { factory: articles, suggestedName: "Articles" });
const lacks = (over: Partial<WebhookDraft>) => {
  const answer = read({ ...newWebhookDraft, ...over });
  return answer.ok ? undefined : `${answer.about}: ${answer.message}`;
};
/** The rules that are sent for one condition. */
const rulesOf = (condition: Partial<Condition>) => {
  const answer = read({ ...newWebhookDraft, conditions: [{ ...newCondition, ...condition }] });
  return answer.ok ? answer.fields.filterRules : answer.message;
};
/** What is sent once these changes were made to the saved one. */
const sentAfter = (change: Partial<WebhookDraft>) => {
  const answer = read({ ...webhookDraftOf(saved), ...change });
  return answer.ok ? changesIn(webhookFieldsIn(saved), answer.fields) : answer.message;
};

describe("the form of a webhook", () => {
  it("starts with all that one needs, and with the name that is suggested until one is typed", () => {
    const fields = { name: "Articles", factoryId: "articles", queueId: "default", armId: "auto", filterRules: [] };
    expect(read(newWebhookDraft)).toEqual({ ok: true, fields, headers: {} });
    expect(read({ ...newWebhookDraft, name: " Site ", factoryId: "clips" })).toEqual({ ok: true, fields: { ...fields, name: "Site", factoryId: "clips" }, headers: {} });
  });

  it("reads a condition as it was typed", () => {
    expect(rulesOf({ path: " event ", value: " post.published " })).toEqual([{ path: "event", op: "eq", value: "post.published" }]);
    expect(rulesOf({ path: "event", op: "neq", value: "post.draft" })).toEqual([{ path: "event", op: "neq", value: "post.draft" }]);
    expect(rulesOf({ path: "title", op: "contains", value: "tea" })).toEqual([{ path: "title", op: "contains", value: "tea" }]);
    expect(rulesOf({ path: "event", op: "in", value: "a, b,, c " })).toEqual([{ path: "event", op: "in", value: ["a", "b", "c"] }]);
    // What was typed for another test does not go along.
    expect(rulesOf({ path: "title", op: "exists", value: "left over" })).toEqual([{ path: "title", op: "exists" }]);
  });

  it("does not drop a condition that is only half filled in", () => {
    expect(rulesOf({})).toBe("Fill in the condition, or remove it");
    expect(rulesOf({ path: "event" })).toBe('Say what "event" has to be');
    expect(rulesOf({ path: "event", op: "in", value: " , " })).toBe('Say what "event" has to be');
    expect(rulesOf({ path: "title", op: "contains" })).toBe('Say what "title" has to contain');
    expect(rulesOf({ path: "event", op: "neq" })).toBe('Say what "event" must not be');
    expect(rulesOf({ value: "post.published" })).toBe("Say which part of the call the condition looks at");
    expect(rulesOf({ op: "exists" })).toBe("Say which part of the call the condition looks at");
    expect(rulesOf({ path: "data..title", value: "tea" })).toBe('"data..title" has a dot too many');
    expect(lacks({ conditions: [newCondition] })).toBe("conditions: Fill in the condition, or remove it");
  });

  it("shows what is saved, and sends only what was changed in it", () => {
    expect(webhookDraftOf(saved).conditions.map(({ path, op, value }) => [path, op, value])).toEqual([["event", "in", "post, published, post.changed"], ["count", "eq", "3"], ["title", "exists", ""]]);
    expect(read(webhookDraftOf(saved))).toEqual({ ok: true, fields: webhookFieldsIn(saved), headers: {} });
    expect(sentAfter({})).toEqual({});
    expect(sentAfter({ name: "Blog", queueId: "default" })).toEqual({ name: "Blog", queueId: "default" });
    // The list with a comma in it and the number stay as they are while nobody touches them.
    const [event, count, title] = webhookDraftOf(saved).conditions;
    expect(event && count && title && sentAfter({ conditions: [event, count, { ...title, op: "eq", value: "tea" }] })).toEqual({
      filterRules: [{ path: "event", op: "in", value: ["post, published", "post.changed"] }, { path: "count", op: "eq", value: 3 }, { path: "title", op: "eq", value: "tea" }],
    });
    expect(count && sentAfter({ conditions: [{ ...count, value: "4" }] })).toEqual({ filterRules: [{ path: "count", op: "eq", value: "4" }] });
    expect(sentAfter({ conditions: [] })).toEqual({ filterRules: [] });
  });

  it("names the headers of a sender that has its own, and only those", () => {
    const answer = read({ ...newWebhookDraft, signatureHeader: " X-Hub-Signature-256 ", idempotencyHeader: "X-Delivery-Id" });
    expect(answer).toMatchObject({ ok: true, headers: { signatureHeader: "x-hub-signature-256" } });
    expect(lacks({ signatureHeader: "", idempotencyHeader: "" })).toBeUndefined();
    expect(lacks({ signatureHeader: "my signature" })).toBe('rest: "my signature" cannot be the name of a header');
    expect(lacks({ idempotencyHeader: "delivery:id" })).toBe('rest: "delivery:id" cannot be the name of a header');
    expect(lacks({ signatureHeader: "x-hook", idempotencyHeader: "X-Hook" })).toBe("rest: The signature and the number of a call need two different headers");
  });

  it("needs a factory, and can still be changed when its own is gone", () => {
    expect(readWebhookDraft(newWebhookDraft, { factory: undefined, suggestedName: "" })).toEqual({ ok: false, about: "factory", message: "There is no factory to run yet" });
    expect(readWebhookDraft(webhookDraftOf(saved), { factory: undefined, suggestedName: "" })).toMatchObject({ ok: true, fields: { factoryId: "articles" } });
  });

  it("says in one line what is folded away", () => {
    const words = (draft: WebhookDraft, isNew: boolean, armName?: string) => webhookRestInWords(draft, { armName, isNew });
    expect(words(newWebhookDraft, true)).toBe("Queue, variant, and the headers of a sender that has its own");
    expect(words(newWebhookDraft, false)).toBe("Queue and variant");
    expect(words(webhookDraftOf(saved), false, "warm")).toBe('In the queue "slow", with the variant "warm"');
    expect(words({ ...newWebhookDraft, signatureHeader: "X-Hub-Signature-256" }, true)).toBe("With other headers");
  });
});
