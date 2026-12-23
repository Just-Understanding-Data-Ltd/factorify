import { describe, expect, it } from "vitest";
import type { WebhookTriggerView } from "../../lib/types";
import { factories, factoryRow } from "../../testing/fixtures";
import { changesIn } from "./run-target";
import { type Condition, newCondition, newWebhookDraft, placesOf, readWebhookDraft, type WebhookDraft, webhookDraftOf, webhookFieldsIn, webhookRestInWords } from "./webhook-draft";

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
/** Its runs cannot do without a topic and sources. */
const letters = factoryRow("letters", {
  name: "Letters",
  inputFields: [
    { key: "topic", label: "Topic", type: "string", description: "What the letter is about", isRequired: true },
    { key: "sources", label: "Sources", type: "json", isRequired: true },
    { key: "tone", label: "Tone", type: "string", isRequired: false },
  ],
});

const read = (draft: WebhookDraft) => readWebhookDraft(draft, { factory: articles, suggestedName: "Articles", saved: null });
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
    const fields = { name: "Articles", factoryId: "articles", queueId: "default", armId: "auto", filterRules: [], payloadMap: [] };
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

  describe("where a call has what a run is given", () => {
    type Map = WebhookTriggerView["payloadMap"];
    const mapped = (payloadMap: Map): WebhookDraft => ({ ...webhookDraftOf({ ...saved, factoryId: "letters", payloadMap }) });
    const pathsIn = (draft: WebhookDraft) => placesOf(draft, letters).map(({ label, path, isNeeded }) => [label, path, isNeeded]);
    /** The map that is sent, or what has to be put right. */
    const sent = (draft: WebhookDraft, places: WebhookDraft["places"] = {}) => {
      const answer = readWebhookDraft({ ...draft, places }, { factory: letters, suggestedName: "Letters", saved: null });
      return answer.ok ? answer.fields.payloadMap : `${answer.about}: ${answer.message}`;
    };

    it("is under its own name while nobody says otherwise, and then the whole call is given", () => {
      expect(pathsIn(newWebhookDraft)).toEqual([["Topic", "topic", true], ["Sources", "sources", true], ["Tone", "tone", false]]);
      expect(sent(newWebhookDraft)).toEqual([]);
      expect(sent(newWebhookDraft, { topic: " topic " })).toEqual([]);
      expect(placesOf(newWebhookDraft, articles)).toEqual([]);
    });

    it("is said of all once it is said of one, since only what is named is read then", () => {
      expect(sent(newWebhookDraft, { topic: " data.title " })).toEqual([{ targetField: "topic", sourcePath: "data.title" }, { targetField: "sources", sourcePath: "sources" }, { targetField: "tone", sourcePath: "tone" }]);
      // Nothing is read for what a run can do without when its place is empty.
      expect(sent(newWebhookDraft, { tone: "" })).toEqual([{ targetField: "topic", sourcePath: "topic" }, { targetField: "sources", sourcePath: "sources" }]);
    });

    it("has to be said of what a run cannot do without", () => {
      expect(sent(newWebhookDraft, { topic: " " })).toBe('rest: Say where a call has "Topic"');
      expect(sent(newWebhookDraft, { sources: "data..links" })).toBe('rest: "data..links" has a dot too many');
      // The factory came to need sources after somebody had said where the rest is.
      const outdated = mapped([{ targetField: "topic", sourcePath: "data.title" }]);
      expect(pathsIn(outdated)).toEqual([["Topic", "data.title", true], ["Sources", "", true], ["Tone", "", false]]);
      expect(sent(outdated)).toBe('rest: Say where a call has "Sources"');
      expect(sent(outdated, { sources: "data.links" })).toEqual([{ targetField: "topic", sourcePath: "data.title" }, { targetField: "sources", sourcePath: "data.links" }]);
    });

    it("does not have to be said before one can be renamed for which it was not", () => {
      const outdated: WebhookTriggerView = { ...saved, factoryId: "letters", payloadMap: [{ targetField: "topic", sourcePath: "data..title" }] };
      const answer = (was: WebhookTriggerView, change: Partial<WebhookDraft>) => readWebhookDraft({ ...webhookDraftOf(was), ...change }, { factory: letters, suggestedName: "", saved: was });
      expect(answer(outdated, { name: "Blog" })).toMatchObject({ ok: true, fields: { name: "Blog", payloadMap: outdated.payloadMap } });
      expect(answer(outdated, { places: { tone: "data.tone" } })).toEqual({ ok: false, about: "rest", message: 'Say where a call has "Sources"' });
      expect(answer({ ...outdated, factoryId: "articles" }, { factoryId: "letters" })).toEqual({ ok: false, about: "rest", message: 'Say where a call has "Sources"' });
    });

    it("stays as it was saved, but for what somebody changes", () => {
      // What the control plane takes and no field shows goes along: what is given instead, and what the factory does not name.
      const map: Map = [{ targetField: "author", sourcePath: "data.by" }, { targetField: "sources", sourcePath: "", fallback: "none" }, { targetField: "topic", sourcePath: "data.title", fallback: "News" }];
      expect(pathsIn(mapped(map))).toEqual([["Topic", "data.title", true], ["Sources", "", true], ["Tone", "", false], ["author", "data.by", false]]);
      expect(sent(mapped(map))).toEqual(map);
      expect(sent(mapped(map), { topic: "title", author: "" })).toEqual([map[1], { targetField: "topic", sourcePath: "title", fallback: "News" }]);
    });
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
    expect(readWebhookDraft(newWebhookDraft, { factory: undefined, suggestedName: "", saved: null })).toEqual({ ok: false, about: "factory", message: "There is no factory to run yet" });
    expect(readWebhookDraft(webhookDraftOf(saved), { factory: undefined, suggestedName: "", saved })).toMatchObject({ ok: true, fields: { factoryId: "articles" } });
  });

  it("says in one line what is folded away", () => {
    const words = (draft: WebhookDraft, isNew: boolean, armName?: string, factory = articles) => webhookRestInWords(draft, { armName, isNew, factory });
    expect(words(newWebhookDraft, true)).toBe("Queue, arm and the headers of a sender that has its own");
    expect(words(newWebhookDraft, false)).toBe("Queue and arm");
    expect(words(newWebhookDraft, false, undefined, letters)).toBe("Queue, arm and what else a call can give");
    expect(words({ ...newWebhookDraft, queueId: "slow", places: { topic: "data.title", tone: "data.tone" } }, false, undefined, letters)).toBe('In the queue "slow", with "Tone" from data.tone');
    expect(words(webhookDraftOf(saved), false, "warm")).toBe('In the queue "slow", with the arm "warm"');
    expect(words({ ...newWebhookDraft, signatureHeader: "X-Hub-Signature-256" }, true)).toBe("With other headers");
  });
});
