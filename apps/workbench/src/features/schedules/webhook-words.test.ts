import { matchesWebhookFilters } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { StartField } from "../../lib/start-values";
import type { WebhookTriggerView } from "../../lib/types";
import { addressAt, callInWords, callsInWords, exampleBody, exampleRequest, filterInWords, isOnlyHere, lastCallInWords, verdictOn, whatToSend, type Words } from "./webhook-words";

type Rule = WebhookTriggerView["filterRules"][number];

const now = Date.parse("2026-12-21T15:30:00Z");
const webhook = (over: Partial<WebhookTriggerView> = {}): WebhookTriggerView => ({
  id: "wh-1", name: "Site", factoryId: "articles", queueId: "default", armId: "auto", secretHint: "whse••••85bb", signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id",
  filterRules: [], payloadMap: [], enabled: true, totalDeliveries: 0, matchedDeliveries: 0, lastDeliveryAt: null, ingestPath: "/v1/webhooks/wh-1/ingest", createdAt: "2026-12-01T07:00:00Z", updatedAt: "2026-12-01T07:00:00Z",
  ...over,
});

/** As it reads, with what is set in code between backquotes. */
const read = (words: Words): string => words.map((word) => (typeof word === "string" ? word : `\`${word.code}\``)).join("");

const published: Rule = { path: "event", op: "eq", value: "post.published" };

/** What the workflow of a factory reads. */
const topic: StartField = { key: "topic", label: "Topic", type: "string", isRequired: true, example: "An example" };
const sources: StartField = { key: "sources", label: "Sources", type: "json", isRequired: true, example: [{ url: "An example" }] };
const tone: StartField = { key: "tone", label: "Tone", type: "enum", options: ["direct", "dry"], isRequired: false, example: "direct" };

describe("a filter in words", () => {
  it.each<[words: string, rules: ReadonlyArray<Rule>]>([
    ["Every call starts a run", []],
    ["Only when `event` is `post.published`", [published]],
    ["Only when `event` is not `post.draft`", [{ path: "event", op: "neq", value: "post.draft" }]],
    ["Only when `data.title` contains `tea`", [{ path: "data.title", op: "contains", value: "tea" }]],
    ["Only when `data.title` is there", [{ path: "data.title", op: "exists" }]],
    ["Only when `event` is `a`", [{ path: "event", op: "in", value: ["a"] }]],
    ["Only when `event` is `a`, `b` or `c`", [{ path: "event", op: "in", value: ["a", "b", "c"] }]],
    ["Only when `count` is `3`, and `live` is `true`", [{ path: "count", op: "eq", value: 3 }, { path: "live", op: "eq", value: true }]],
    ["Only when `event` is `a` or `b`, `lang` is `en`, and `title` is there", [{ path: "event", op: "in", value: ["a", "b"] }, { path: "lang", op: "eq", value: "en" }, { path: "title", op: "exists" }]],
    // Nothing that a person can choose here, but the control plane takes them.
    ['Only when `label` is `""`', [{ path: "label", op: "eq", value: "" }]],
    ["Only when `event` is one of none", [{ path: "event", op: "in", value: [] }]],
  ])("%s", (words, rules) => {
    expect(read(filterInWords(rules))).toBe(words);
  });
});

describe("the calls of a webhook in words", () => {
  it("say how many started a run, and how many its filter left out", () => {
    const words = (matchedDeliveries: number, totalDeliveries: number) => callsInWords(webhook({ matchedDeliveries, totalDeliveries }));
    expect(words(0, 0)).toEqual({ started: "No runs started yet" });
    expect(words(1, 1)).toEqual({ started: "1 run started" });
    expect(words(12, 15)).toEqual({ started: "12 runs started", leftOut: "3 calls left out by its filter" });
    expect(words(0, 1)).toEqual({ started: "No runs started yet", leftOut: "1 call left out by its filter" });
  });

  it("say of each what became of it, and whether it was only a test", () => {
    const call = { id: "whd-1", trigger_id: "wh-1", delivery_key: "d-1", status: "enqueued", enqueued_run_id: "run_1", detail: "Enqueued run run_1 on articles", created_at: "2026-12-21T13:30:00Z", signed_sha256: "ab12" } as const;
    expect(callInWords(call)).toEqual({ text: "Started a run", runId: "run_1", isTest: false });
    expect(callInWords({ ...call, delivery_key: "test_1", signed_sha256: null })).toEqual({ text: "Started a run", runId: "run_1", isTest: true });
    const leftOut = 'Left out by the filter: event is "post.draft", not "post.published"';
    expect(callInWords({ ...call, status: "filtered", enqueued_run_id: null, detail: leftOut })).toEqual({ text: leftOut, isTest: false });
    // One from before signatures were kept is no test because of that.
    expect(callInWords({ ...call, signed_sha256: null }).isTest).toBe(false);
  });

  it("say when it was called last, and what becomes of a call while it is off", () => {
    const words = (over: Partial<WebhookTriggerView>) => lastCallInWords(webhook(over), now);
    const lastDeliveryAt = "2026-12-21T13:30:00Z";
    // One that was refused is not counted, so nobody can say that it was never called.
    expect(words({})).toEqual({ text: "No call got through yet" });
    expect(words({ lastDeliveryAt })).toEqual({ text: "Last called 2 hours ago", detail: "Today at 13:30" });
    // It came in since the clock of the page moved on last.
    expect(words({ lastDeliveryAt: new Date(now + 20_000).toISOString() }).text).toBe("Last called just now");
    expect(words({ enabled: false })).toEqual({ text: "Off", detail: "Every call is refused" });
    expect(words({ enabled: false, lastDeliveryAt })).toEqual({ text: "Off", detail: "Every call is refused. Last called 2 hours ago" });
  });
});

it("has the address at which this page was opened, and tells when only this computer knows that one", () => {
  expect(addressAt("https://factory.example", webhook())).toBe("https://factory.example/v1/webhooks/wh-1/ingest");
  expect(["http://localhost:4310", "http://127.0.0.1:4310", "http://[::1]:4310", "http://localhost"].map(isOnlyHere)).toEqual([true, true, true, true]);
  expect(["https://factory.example", "http://studio:4310", "http://localhost.example", "http://10.0.0.7:4310"].map(isOnlyHere)).toEqual([false, false, false, false]);
});

describe("an example of what to send", () => {
  const decode = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject));

  it.each<[body: string, rules: ReadonlyArray<Rule>]>([
    ['{"title":"A test"}', []],
    ['{"event":"post.published","title":"A test"}', [published]],
    ['{"event":"a","title":"A test"}', [{ path: "event", op: "in", value: ["a", "b"] }]],
    ['{"data":{"lang":"en","live":true},"title":"A test"}', [{ path: "data.lang", op: "eq", value: "en" }, { path: "data.live", op: "eq", value: true }]],
    ['{"title":"All about tea"}', [{ path: "title", op: "eq", value: "All about tea" }, { path: "title", op: "contains", value: "tea" }]],
    ['{"title":"A test"}', [{ path: "title", op: "exists" }, { path: "event", op: "neq", value: "post.draft" }]],
    ['{"author":"An example","title":"A test"}', [{ path: "author", op: "exists" }]],
    ['{"labels":[{"name":"bug"}],"title":"A test"}', [{ path: "labels.0.name", op: "eq", value: "bug" }]],
    ['{"labels":[{"name":"bug","by":"me"}],"title":"A test"}', [{ path: "labels.0.name", op: "eq", value: "bug" }, { path: "labels.0.by", op: "eq", value: "me" }]],
    ['{"0":"first","labels":["bug"],"title":"A test"}', [{ path: "0", op: "eq", value: "first" }, { path: "labels.0", op: "eq", value: "bug" }]],
  ])("passes the filter that it is for: %s", (body, filterRules) => {
    expect(exampleBody(webhook({ filterRules }), [])).toBe(body);
    expect(matchesWebhookFilters(decode(body), filterRules)).toEqual({ matched: true });
  });

  it("has what the webhook reads from a call, unless it can do without", () => {
    const payloadMap = [{ targetField: "topic", sourcePath: "data.title" }, { targetField: "source", sourcePath: "data.source", fallback: "site" }];
    expect(exampleBody(webhook({ payloadMap, filterRules: [published] }), [])).toBe('{"event":"post.published","data":{"title":"A test"}}');
  });

  it("has what the runs of its factory cannot do without, where the webhook looks for it", () => {
    expect(exampleBody(webhook(), [topic, sources, tone])).toBe('{"topic":"An example","sources":[{"url":"An example"}]}');
    expect(exampleBody(webhook(), [{ key: "topic", label: "Topic", type: "string", isRequired: true }])).toBe('{"topic":"A test"}');
    // The filter has the last word on what a value is.
    const tea: Rule = { path: "topic", op: "contains", value: "tea" };
    expect(exampleBody(webhook({ filterRules: [published, tea, { path: "sources", op: "exists" }] }), [topic, sources])).toBe('{"topic":"tea","sources":[{"url":"An example"}],"event":"post.published"}');
    const payloadMap = [{ targetField: "topic", sourcePath: "data.title" }, { targetField: "sources", sourcePath: "data.links", fallback: "none" }, { targetField: "tone", sourcePath: "data.tone" }];
    expect(exampleBody(webhook({ payloadMap }), [topic, sources, tone])).toBe('{"data":{"title":"An example"}}');
  });

  it("goes with words that say what a call has to have", () => {
    const words = (over: Partial<WebhookTriggerView>, fields: ReadonlyArray<StartField>) => read(whatToSend(webhook(over), fields));
    expect(words({}, [])).toBe("A JSON object. What is in it becomes the start values of the run.");
    expect(words({}, [topic])).toBe("A JSON object with `topic`. Without that it is refused.");
    expect(words({}, [topic, sources, tone])).toBe("A JSON object with `topic` and `sources`. Without them it is refused. It can also have `tone`.");
    expect(words({ filterRules: [published] }, [tone])).toBe("A JSON object. It can also have `tone`. A run starts only when `event` is `post.published`.");
    const payloadMap = [{ targetField: "topic", sourcePath: "data.title" }, { targetField: "sources", sourcePath: "data.links", fallback: "none" }];
    expect(words({ payloadMap }, [topic, sources, tone])).toBe("A JSON object with `data.title`. Without that it is refused. It can also have `data.links`.");
  });

  it("is told what becomes of it, before it is sent", () => {
    const some = webhook({ filterRules: [published] });
    expect(verdictOn('{"event":"post.published"}', some, [])).toEqual({ tone: "good", text: "This should get through" });
    expect(verdictOn("{}", webhook(), [tone])).toEqual({ tone: "good", text: "This should get through" });
    expect(verdictOn('{"event":"post.draft"}', some, [topic])).toEqual({ tone: "waits", text: 'Its filter leaves this out: event is "post.draft", not "post.published"' });
    for (const body of ["", "{", "[1]", "null", '"text"']) expect(verdictOn(body, webhook(), [])).toEqual({ tone: "bad", text: 'This is not a JSON object, such as {"title":"A test"}' });
  });

  it("is told that it would be refused without what the run needs", () => {
    const some = webhook({ filterRules: [published] });
    expect(verdictOn('{"event":"post.published"}', some, [topic, tone])).toEqual({ tone: "waits", text: "It would be refused: topic is missing" });
    expect(verdictOn("{}", webhook(), [topic, sources])).toEqual({ tone: "waits", text: "It would be refused: topic and sources are missing" });
    expect(verdictOn('{"topic":"Tea","sources":[]}', webhook(), [topic, sources])).toEqual({ tone: "good", text: "This should get through" });
    const mapped = webhook({ payloadMap: [{ targetField: "topic", sourcePath: "data.title" }] });
    expect(verdictOn('{"topic":"Tea"}', mapped, [topic])).toEqual({ tone: "waits", text: "It would be refused: data.title is missing" });
  });

  it("is a command that signs what it sends, under the names of the headers that the webhook reads", () => {
    expect(exampleRequest("https://factory.example/v1/webhooks/wh-1/ingest", webhook({ filterRules: [published], signatureHeader: "x-hub-signature-256", idempotencyHeader: "x-github-delivery" }), [])).toBe(
      [
        "SECRET='paste the secret here'",
        `BODY='{"event":"post.published","title":"A test"}'`,
        "ID=$(openssl rand -hex 8)",
        `SIGNATURE=$(printf '%s.%s' "$ID" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')`,
        "curl 'https://factory.example/v1/webhooks/wh-1/ingest' \\",
        "  -H 'content-type: application/json' \\",
        `  -H 'x-github-delivery: '"$ID" \\`,
        `  -H 'x-hub-signature-256: sha256='"$SIGNATURE" \\`,
        `  --data-raw "$BODY"`,
      ].join("\n"),
    );
  });

  it("runs nothing that the webhook says, whatever its filter and its headers are called", () => {
    const filterRules: ReadonlyArray<Rule> = [{ path: "author", op: "eq", value: "O'Hara $(id)" }];
    const command = exampleRequest("https://factory.example/", webhook({ filterRules, idempotencyHeader: "x-`id`", signatureHeader: "x-'$(id)" }), []);
    expect(command).toContain(`BODY='{"author":"O'\\''Hara $(id)","title":"A test"}'`);
    expect(command).toContain(`-H 'x-\`id\`: '"$ID"`);
    expect(command).toContain(`-H 'x-'\\''$(id): sha256='"$SIGNATURE"`);
  });
});
