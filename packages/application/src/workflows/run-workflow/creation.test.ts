import type { SQLOutputValue } from "node:sqlite";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { signWebhookPayload } from "@domains/factories";
import { pinnedWorkflow, runInput } from "@domains/factory-runs";
import { acceptedBy } from "@factorify/sdk/protocol";
import { runMigrations } from "../../platform/db/migrations";
import { openTestDb } from "../../platform/testing";
import { checkVerticalPlugin, registerVerticalPlugin } from "../plugins";
import { addStagesFactory, ARTICLE, factory, ok, openWorkflowTest, T0, type WorkflowTest } from "./testing";
import { resolveApproval } from "../../features/approvals/use-cases";
import { addBenchmarkCase, replayBenchmark } from "../../features/benchmarks/use-cases";
import { proposeTopics, pushCsvToQueue } from "../../features/queues/use-cases";
import { resumeRun, spawnChildRun } from "../../features/runs/use-cases";
import { createSchedule, triggerSchedule, updateSchedule } from "../../features/schedules/use-cases";
import { createWebhook, ingestWebhook, listWebhooks, testWebhook, updateWebhook } from "../../features/webhooks/use-cases";

const rubricOf = (manifestJson: SQLOutputValue | undefined) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ rubric: Schema.Json })))(manifestJson).rubric;

// @spec INV-DUR-006
it("pins the factory's workflow and rubric on a run however it is created, over anything the caller supplies", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest();
  const forged = { workflow: { name: "forged", version: 9 }, rubric: { passMark: 1, criteriaJson: "[]" } };
  yield* t.push("pushed", "fac", forged);
  yield* spawnChildRun.run(t.deps, { parentRunId: "pushed", parentStageId: "a", factoryId: "fac", runId: "spawned", title: "C", payloadJson: JSON.stringify(forged) });
  const topics = yield* proposeTopics.run(t.deps, { queueId: "default", factoryId: "fac", topics: [{ title: "Topic", payloadJson: JSON.stringify(forged) }] });
  const { schedule } = yield* createSchedule.run(t.deps, { name: "Nightly", factoryId: "fac", cronExpr: "0 3 * * *" });
  const scheduled = yield* triggerSchedule.run(t.deps, { scheduleId: schedule.id });
  const { trigger, signingSecretOnce } = yield* createWebhook.run(t.deps, { name: "Hook", factoryId: "fac" });
  const rawBody = JSON.stringify({ title: "Hook", ...forged });
  yield* ingestWebhook.run(t.deps, {
      triggerId: trigger.id,
      rawBody,
      headers: { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce), "x-delivery-id": "d-1" },
    });
  const { suite } = yield* addBenchmarkCase.run(t.deps, { suiteId: "auto", runId: "pushed" });
  yield* replayBenchmark.run(t.deps, { suiteId: suite.id });

  const pins = new Map(
    t.db.raw
      .prepare(`SELECT id, factory_id, manifest_json FROM factory_runs`)
      .all()
      .map((row) => [`${String(row["id"])}`, { factoryId: row["factory_id"], workflow: pinnedWorkflow(String(row["manifest_json"])), rubric: rubricOf(row["manifest_json"]) }]),
  );
  expect([...pins.keys()]).toEqual(expect.arrayContaining(["pushed", "spawned", ...topics.accepted.map((a) => a.runId), ...scheduled.createdRunIds]));
  for (const [id, pin] of pins) {
    if (pin.factoryId === "fac") expect(pin, id).toMatchObject({ workflow: ARTICLE, rubric: { passMark: 80, criteriaJson: '["clear"]' } });
  }
  expect([...pins.keys()].some((id) => id.startsWith("whrun"))).toBe(true);
})));

const runs = (t: WorkflowTest) => t.db.raw.prepare(`SELECT id FROM factory_runs ORDER BY id`).all().map((row) => row["id"]);
/** What a refused call said. */
const refusal = <A, E extends { readonly code: string; readonly message: string }, R>(call: Effect.Effect<A, E, R>) =>
  call.pipe(Effect.match({ onSuccess: () => "queued", onFailure: ({ code, message }) => `${code}: ${message}` }));

// SQLite reads no JSON of more than 1000 levels, and looks for the next run in what all queued runs were given.
// @spec INV-DISPATCH-104
it("refuses an input nested too deep to be read back, whoever sends it, and the other runs are still taken", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest();
  yield* t.push("parent");
  const parent = yield* t.take("parent");
  const nested = (levels: number) => `{"title":"Deep","tree":${"[".repeat(levels)}${"]".repeat(levels)}}`;
  const deep = nested(1_500);
  const why = "is nested more than 500 levels deep";
  const { trigger, signingSecretOnce } = yield* createWebhook.run(t.deps, { name: "Hook", factoryId: "fac" });
  const deliver = (rawBody: string) =>
    ingestWebhook.run(t.deps, { triggerId: trigger.id, rawBody, headers: { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce), "x-delivery-id": "d-1" } });
  expect(yield* refusal(deliver(deep))).toBe(`bad_request: This delivery ${why}`);
  expect(yield* refusal(t.deps.queueAndon.pushBatch("default", { factoryId: "fac", items: [{ title: "Deep", payloadJson: deep }] }))).toBe(`bad_request: Item 1 ("Deep") ${why}. Nothing in this batch was queued`);
  expect(yield* refusal(proposeTopics.run(t.deps, { queueId: "default", factoryId: "fac", topics: [{ title: "Deep", payloadJson: deep }] }))).toContain(why);
  expect(yield* refusal(createSchedule.run(t.deps, { name: "Deep", factoryId: "fac", cronExpr: "0 3 * * *", payloadJson: deep }))).toContain(why);
  const input = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(deep);
  expect(yield* parent.ask({ kind: "child", name: "part", factoryId: "fac", title: "Part", input })).toMatchObject({ outcome: { ok: false, error: { signature: "child_refused", message: `The input ${why}` } } });

  yield* t.push("next");
  expect(yield* t.claim()).toMatchObject({ id: "next" });
  // One that is only deep is a run like any other.
  expect(yield* deliver(nested(499))).toMatchObject({ status: "enqueued" });
  expect(yield* t.claim()).toMatchObject({ title: "Deep" });
})));

describe("a factory that cannot run", () => {
  const cannotRun = ["old", "no-such-factory"];

  it("has every way of queueing a run refused as a bad request that names it", () => Effect.runPromise(Effect.gen(function* () {
    const t = yield* openWorkflowTest();
    addStagesFactory(t.db, "old");
    yield* t.push("parent");
    for (const factoryId of cannotRun) {
      const refused = [
        refusal(t.push("pushed", factoryId)),
        refusal(proposeTopics.run(t.deps, { queueId: "default", factoryId, topics: [{ title: "Topic", payloadJson: "{}" }] })),
        refusal(spawnChildRun.run(t.deps, { parentRunId: "parent", parentStageId: "a", factoryId, title: "C", payloadJson: "{}" })),
        refusal(createWebhook.run(t.deps, { name: "Hook", factoryId })),
        refusal(
          createSchedule.run(t.deps, { name: "Nightly", factoryId, cronExpr: "0 3 * * *" }).pipe(
            Effect.flatMap(({ schedule }) => triggerSchedule.run(t.deps, { scheduleId: schedule.id })),
          ),
        ),
      ];
      for (const said of yield* Effect.all(refused)) {
        expect(said).toMatch(/^bad_request: /);
        expect(said).toContain(`"${factoryId}"`);
      }
    }
    expect(runs(t)).toEqual(["parent"]);
  })));

  it("has a workflow that waits on a child of it told so", () => Effect.runPromise(Effect.gen(function* () {
    const t = yield* openWorkflowTest();
    addStagesFactory(t.db, "old");
    yield* t.push("parent");
    const run = yield* t.take("parent");
    const asked = yield* run.ask({ kind: "child", name: "part", factoryId: "old", title: "Part", input: {} });
    expect(asked).toMatchObject({ state: "ready", outcome: { ok: false, error: { signature: "child_refused" } } });
    expect(runs(t)).toEqual(["parent"]);
  })));

  it("has a due schedule skipped, which says why, and a delivery refused without being remembered", () => Effect.runPromise(Effect.gen(function* () {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const t = yield* openWorkflowTest();
    const { schedule } = yield* createSchedule.run(t.deps, { name: "Hourly", factoryId: "fac", cronExpr: "0 * * * *" });
    const { trigger, signingSecretOnce } = yield* createWebhook.run(t.deps, { name: "Hook", factoryId: "fac" });
    t.db.raw.exec(`UPDATE factories SET workflow_name = NULL, workflow_version = NULL WHERE id = 'fac'`);

    const fired = yield* t.deps.schedules.tickDueSchedules(new Date(schedule.next_run_at), 3_600);
    expect(fired).toMatchObject([{ outcome: "skipped", createdRunIds: [] }]);
    const after = yield* t.deps.schedules.getSchedule(schedule.id);
    expect(after?.last_error).toContain('"fac" has no workflow');
    expect(after && after.next_run_at > schedule.next_run_at).toBe(true);

    const deliver = ingestWebhook.run(t.deps, {
      triggerId: trigger.id,
      rawBody: "{}",
      headers: { "x-factorify-signature": signWebhookPayload("{}", signingSecretOnce), "x-delivery-id": "d-1" },
    });
    expect(yield* refusal(deliver)).toContain('"fac" has no workflow');
    expect(runs(t)).toEqual([]);
    // Once the factory can run, the sender's next try is taken.
    yield* registerVerticalPlugin(t.db, { id: "test", name: "Test", version: "2", rubrics: [], arms: [], factories: [factory("fac")] });
    expect(yield* deliver).toMatchObject({ status: "enqueued" });
    vi.useRealTimers();
  })));
});

describe("an input that its factory's workflow cannot read", () => {
  const Article = Schema.Struct({ topic: Schema.String, words: Schema.optionalKey(Schema.Int) });
  const settings = acceptedBy(Schema.Struct({ tone: Schema.Literals(["direct", "dry"]) }));
  const takes = <A, I>(t: WorkflowTest, input: Schema.Codec<A, I>) =>
    registerVerticalPlugin(t.db, { id: "strict", name: "Strict", version: "1", rubrics: [], arms: [{ id: "strict-dry", factoryId: "strict", slug: "dry", status: "active", configJson: '{"tone":"dry"}' }], factories: [factory("strict", { schemas: { input: acceptedBy(input), settings } })] });
  const open = Effect.gen(function* () {
    const t = yield* openWorkflowTest();
    yield* takes(t, Article);
    const queue = { queueId: "typo", factoryId: "strict" };
    return {
      ...t,
      items: (...given: ReadonlyArray<Schema.JsonObject>) =>
        t.deps.queueAndon.pushBatch("typo", { factoryId: "strict", items: given.map((input, index) => ({ title: `Article ${index + 1}`, payloadJson: JSON.stringify(input) })) }),
      topics: (...given: ReadonlyArray<readonly [title: string, input: Schema.JsonObject]>) =>
        proposeTopics.run(t.deps, { ...queue, topics: given.map(([title, input]) => ({ title, payloadJson: JSON.stringify(input) })) }),
      csv: (csv: string) => pushCsvToQueue.run(t.deps, { ...queue, csv }),
      schedule: (input: Schema.JsonObject) => createSchedule.run(t.deps, { name: "Hourly", factoryId: "strict", cronExpr: "0 * * * *", payloadJson: JSON.stringify(input) }),
      queues: () => t.db.raw.prepare(`SELECT id FROM queues ORDER BY id`).all().map((row) => row["id"]),
    };
  });

  // @spec INV-WF-126
  it("is refused whichever way a run is asked for, in words that say all that is wrong, and nothing is written", () => Effect.runPromise(Effect.gen(function* () {
    const t = yield* open;
    yield* t.push("parent");
    const why = `does not fit what "strict" takes: Missing key at ["topic"], Expected number at ["words"]`;
    const bad = { words: "many" };
    const spawn = spawnChildRun.run(t.deps, { parentRunId: "parent", parentStageId: "a", factoryId: "strict", title: "C", payloadJson: JSON.stringify(bad) });
    const before = t.queues();
    expect(yield* refusal(t.items({ topic: "Tea" }, bad))).toBe(`bad_request: Item 2 ("Article 2") ${why}. Nothing in this batch was queued`);
    expect(yield* refusal(t.csv("title,words\nTea,many"))).toBe(`bad_request: Item 1 ("Tea") ${why}. Nothing in this batch was queued`);
    expect(yield* refusal(t.topics(["Tea", { topic: "Tea" }], ["Coffee", bad]))).toBe(`bad_request: Topic 2 ("Coffee") ${why}. Nothing in this proposal was queued`);
    expect(yield* refusal(t.schedule(bad))).toBe(`bad_request: What it starts its runs with ${why}`);
    expect(yield* refusal(spawn)).toBe(`bad_request: The input ${why}`);
    expect(t.queues()).toEqual(before);
    expect(runs(t)).toEqual(["parent"]);
    const parent = yield* t.take("parent");
    expect(yield* parent.ask({ kind: "child", name: "part", factoryId: "strict", title: "Part", input: "Tea" })).toEqual({
      state: "ready",
      outcome: { ok: false, error: { signature: "child_refused", message: `The input does not fit what "strict" takes: Expected object` } },
    });
  })));

  // @spec INV-WF-126
  it("is told from one that fits, from one that was there before, and from what nobody can know", () => Effect.runPromise(Effect.gen(function* () {
    const t = yield* open;
    // What the workflow does not name is no mistake: it takes no notice of it.
    const first = yield* t.items({ topic: "Tea", words: 3, extra: "more" });
    expect(first.enqueued).toHaveLength(1);
    expect((yield* t.topics(["Coffee", { topic: "Coffee" }])).accepted).toHaveLength(1);
    // Its next version needs more. A run that is there is not made again, so what it was given is as good as it was.
    yield* takes(t, Schema.Struct({ ...Article.fields, audience: Schema.String }));
    expect(yield* t.items({ topic: "Tea", words: 3, extra: "more" })).toMatchObject({ enqueued: [], duplicateRunIds: first.enqueued });
    expect(yield* t.topics(["coffee", {}])).toMatchObject({ accepted: [], rejected: [{ title: "coffee", reason: "duplicate_existing" }] });
    expect(yield* refusal(t.items({ topic: "Cake" }))).toContain(`Missing key at ["audience"]`);
    // The factory "fac" says nothing of what it takes.
    expect((yield* t.push("anything", "fac", { words: "many" })).enqueued).toEqual(["anything"]);
  })));

  // Every cell of a CSV is a text, so no CSV could start a run of a workflow that takes a number. Excel writes TRUE.
  it("is not what stands in a CSV for a number, a yes or no or a list, which are taken for that where the workflow takes no text", () => Effect.runPromise(Effect.gen(function* () {
    const t = yield* open;
    yield* takes(t, Schema.Struct({ ...Article.fields, urgent: Schema.optionalKey(Schema.Boolean), sources: Schema.optionalKey(Schema.Array(Schema.String)), code: Schema.String, size: Schema.optionalKey(Schema.NullOr(Schema.Number)) }));
    const { enqueued } = yield* t.csv('title,topic,words,urgent,sources,code,size,extra\nTea,12,120,TRUE,"[""a"",""b""]",007,1.5,3\nMilk,true,,,,,null,\n');
    const manifest = t.db.raw.prepare(`SELECT manifest_json FROM factory_runs WHERE id = ?`);
    expect(enqueued.map((id) => runInput(String(manifest.get(id)?.["manifest_json"])))).toEqual([
      { title: "Tea", topic: "12", words: 120, urgent: true, sources: ["a", "b"], code: "007", size: 1.5, extra: "3" },
      // An empty cell of a field that takes no text says nothing.
      { title: "Milk", topic: "true", code: "", size: null, extra: "" },
    ]);
    expect(yield* refusal(t.csv("topic,code,words\nTea,1,1.5"))).toContain(`Expected an integer at ["words"]`);
    expect(yield* refusal(t.csv("topic,code,urgent\nTea,1,yes"))).toContain(`Expected boolean at ["urgent"]`);
  })));

  // A field that may be left out was left out without a word when its heading had a capital.
  // @spec INV-DISPATCH-100
  it("is not what stands under a heading that is a field of the workflow but for its case", () => Effect.runPromise(Effect.gen(function* () {
    const t = yield* open;
    const inputOf = Effect.fnUntraced(function* (csv: string) {
      const { enqueued } = yield* t.csv(csv);
      return enqueued.map((id) => runInput(String(t.db.raw.prepare(`SELECT manifest_json FROM factory_runs WHERE id = ?`).get(id)?.["manifest_json"])));
    });
    expect(yield* inputOf("Title;TOPIC;Words;Extra\nTea;green;120;more\n")).toEqual([{ Title: "Tea", topic: "green", words: 120, Extra: "more" }]);
    expect(yield* refusal(t.csv("Topic,Words\nTea,many"))).toContain(`Expected number at ["words"]`);
    // What is written as the workflow has it goes first.
    expect(yield* inputOf("topic,Topic\nTea,Milk\n")).toEqual([{ topic: "Tea", Topic: "Milk" }]);
    expect(yield* inputOf("Topic,topic\nWine,Beer\n")).toEqual([{ topic: "Beer", Topic: "Wine" }]);
    yield* takes(t, Schema.Struct({ topic: Schema.String, Topic: Schema.optionalKey(Schema.String) }));
    expect(yield* inputOf("topic,Topic\nRum,Gin\n")).toEqual([{ topic: "Rum", Topic: "Gin" }]);
  })));

  // @spec INV-WF-126
  it("is refused of a schedule when it is saved, set off or due, and the schedule can still be paused, renamed and mended", () => Effect.runPromise(Effect.gen(function* () {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const t = yield* open;
    // What it starts its runs with also changes the settings of their arm.
    expect(yield* refusal(t.schedule({ topic: "Tea", tone: "bold" }))).toBe(`bad_request: What it starts its runs with does not fit the settings of "strict": Expected "direct" | "dry" at ["tone"]`);
    const { schedule } = yield* t.schedule({ topic: "Tea", tone: "direct" });
    expect(schedule.obstacle).toBeNull();
    const change = (patch: Omit<Parameters<typeof updateSchedule.run>[1], "scheduleId">) => updateSchedule.run(t.deps, { scheduleId: schedule.id, ...patch });
    const mistake = `What it starts its runs with does not fit what "strict" takes: Missing key at ["topic"]`;
    expect(yield* refusal(change({ payloadJson: "{}" }))).toBe(`bad_request: ${mistake}`);

    yield* takes(t, Schema.Struct({ ...Article.fields, audience: Schema.String }));
    const outdated = `What it starts its runs with does not fit what "strict" takes: Missing key at ["audience"]`;
    expect(yield* refusal(triggerSchedule.run(t.deps, { scheduleId: schedule.id }))).toBe(`bad_request: ${outdated}`);
    expect(yield* t.deps.schedules.tickDueSchedules(new Date(schedule.next_run_at), 3_600)).toMatchObject([{ outcome: "skipped", createdRunIds: [] }]);
    expect(yield* t.deps.schedules.getSchedule(schedule.id)).toMatchObject({ last_error: outdated, obstacle: { kind: "values", message: outdated } });
    expect((yield* change({ name: "Now and then", status: "paused" })).schedule).toMatchObject({ name: "Now and then", status: "paused" });
    expect((yield* change({ payloadJson: '{"topic":"Tea","audience":"cooks"}', status: "active" })).schedule).toMatchObject({ obstacle: null });
    expect((yield* triggerSchedule.run(t.deps, { scheduleId: schedule.id })).createdRunIds).toHaveLength(1);
    // Another factory takes something else.
    const elsewhere = yield* createSchedule.run(t.deps, { name: "Other", factoryId: "fac", cronExpr: "0 * * * *" });
    expect(yield* refusal(updateSchedule.run(t.deps, { scheduleId: elsewhere.schedule.id, factoryId: "strict" }))).toContain(`Missing key at ["topic"], Missing key at ["audience"]`);
    vi.useRealTimers();
  })));

  // @spec INV-WF-126
  it("is refused of a webhook when no delivery could fit, and of a delivery that does not, which is taken once it does", () => Effect.runPromise(Effect.gen(function* () {
    const t = yield* open;
    const hook = (payloadMap: Parameters<typeof createWebhook.run>[1]["payloadMap"], factoryId = "strict") => createWebhook.run(t.deps, { name: "Hook", factoryId, ...(payloadMap ? { payloadMap } : {}) });
    const topic = { targetField: "topic", sourcePath: "title" };
    const words = { targetField: "words", sourcePath: "length" };
    expect(yield* refusal(hook([words]))).toBe(`bad_request: Its payload map gives no "topic", which "strict" needs`);
    expect(yield* refusal(hook([topic, { ...words, fallback: "many" }]))).toBe(`bad_request: The fallback of "words" in its payload map does not fit what "strict" takes: Expected number`);
    const loose = yield* hook([words], "fac");
    expect(yield* refusal(updateWebhook.run(t.deps, { triggerId: loose.trigger.id, factoryId: "strict" }))).toBe(`bad_request: Its payload map gives no "topic", which "strict" needs`);

    const { trigger, signingSecretOnce } = yield* hook([topic, { ...words, fallback: 300 }]);
    expect(trigger.obstacle).toBeNull();
    const deliver = (body: Schema.JsonObject, id: string) => {
      const rawBody = JSON.stringify(body);
      return ingestWebhook.run(t.deps, { triggerId: trigger.id, rawBody, headers: { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce), "x-delivery-id": id } });
    };
    expect(yield* refusal(deliver({ length: 12 }, "d-1"))).toBe(`bad_request: This delivery does not fit what "strict" takes: Missing key at ["topic"]`);
    expect(yield* refusal(testWebhook.run(t.deps, { triggerId: trigger.id, rawBody: '{"title":7}' }))).toContain(`Expected string at ["topic"]`);
    expect(yield* deliver({ title: "Tea" }, "d-2")).toMatchObject({ status: "enqueued" });

    yield* takes(t, Schema.Struct({ ...Article.fields, audience: Schema.String }));
    expect((yield* listWebhooks.run(t.deps, {})).triggers.find(({ id }) => id === trigger.id)?.obstacle).toBe(`Its payload map gives no "audience", which "strict" needs`);
    expect(yield* refusal(deliver({ title: "Cake" }, "d-3"))).toContain(`Missing key at ["audience"]`);
    yield* takes(t, Article);
    // Nothing was kept of the one that was refused, so that the sender's next try is not taken for a duplicate.
    expect(yield* deliver({ title: "Cake" }, "d-3")).toMatchObject({ status: "enqueued" });
    expect(t.db.raw.prepare(`SELECT total_deliveries, matched_deliveries FROM webhook_triggers WHERE id = ?`).get(trigger.id)).toEqual({ total_deliveries: 2, matched_deliveries: 2 });
  })));
});

// @spec INV-DUR-006
it("keeps a run on the version it was created with when its factory moves on, through a resume too", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest();
  yield* t.push("r1");
  const { factories, ...plugin } = { id: "test", name: "Test", version: "2", rubrics: [], arms: [], factories: [factory("fac", { workflow: { name: "article", version: 2 } })] };
  yield* registerVerticalPlugin(t.db, { ...plugin, factories });
  yield* t.push("r2");
  expect(yield* (yield* t.take("r1")).finish(ok())).toBe("passed");
  expect(yield* t.claim()).toBeNull();
  yield* t.register("w2", { workflows: ["article@2"] });
  expect((yield* t.claim("w2"))?.id).toBe("r2");
  yield* resumeRun.run(t.deps, { runId: "r1" });
  expect(yield* t.claim("w2")).toBeNull();
  expect((yield* t.claim("w1"))?.id).toBe("r1");
})));

// @spec INV-DUR-006
it("keeps the version through a retry and a rewind", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest(mergeFactorifyConfig({ retry: { ...defaultFactorifyConfig.retry, initialIntervalSec: 0 } }));
  yield* t.push("r1");
  yield* registerVerticalPlugin(t.db, { id: "test", name: "Test", version: "2", rubrics: [], arms: [], factories: [factory("fac", { workflow: { name: "article", version: 2 } })] });
  yield* t.register("w2", { workflows: ["article@2"] });
  const first = yield* t.take("r1");
  yield* first.step("write");
  yield* first.startStep("check");
  yield* first.retry("check", { signature: "down", message: "down" });
  expect(yield* t.claim("w2")).toBeNull();
  const second = yield* t.take("r1");
  yield* second.ask({ kind: "review", name: "ok" });
  yield* second.waitFor("ok");
  yield* resolveApproval.run(t.deps, { approvalId: yield* t.gate("r1", "ok"), decision: "rewind", reviewer: "alice", rewindToStage: "write" });
  expect(yield* t.claim("w2")).toBeNull();
  expect((yield* (yield* t.take("r1")).open()).workflow).toEqual(ARTICLE);
})));

it("takes only the name and version of the workflow a vertical exports, which is code", () => {
  const spec = factory("fac");
  const circular: { self?: object } = {};
  circular.self = circular;
  const poster = () => "run";
  poster.version = 3;
  poster.input = circular;
  for (const workflow of [{ name: "poster", version: 3, input: circular, run: () => "run" }, poster]) {
    const { plugin, warnings } = checkVerticalPlugin("test", { id: "v", name: "V", version: "1", rubrics: [], arms: [], factories: [{ ...spec, workflow }] });
    expect(warnings).toEqual([]);
    expect(plugin?.factories[0]?.workflow).toEqual({ name: "poster", version: 3 });
  }
  const { plugin, warnings } = checkVerticalPlugin("test", { id: "v", name: "V", version: "1", rubrics: [], arms: [], factories: [{ ...spec, workflow: { name: "poster", version: 0 } }] });
  expect(plugin?.factories).toEqual([]);
  expect(warnings).toHaveLength(1);
});

const Columns = Schema.Array(Schema.Struct({ name: Schema.String }));
const NEW_COLUMNS = {
  factory_runs: ["required_capabilities", "arm_reward"],
  factories: ["workflow_name", "workflow_version", "agents_json"],
  workers: ["workflows_json", "load_json"],
  workflow_journal: [
    "kind",
    "started_seq",
    "finished_seq",
    "started_at",
    "finished_at",
    "attempt",
    "worker_id",
    "duration_ms",
    "cost_millicents",
    "score",
    "blockers",
    "artifact_json",
    "agents_json",
    "child_run_id",
    "wait_json",
    "awaited",
  ],
} as const;

it("adds the workflow columns to a database from before them", () => Effect.runPromise(Effect.gen(function* () {
  const db = yield* openTestDb();
  for (const [table, columns] of Object.entries(NEW_COLUMNS)) for (const column of columns) db.raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  yield* runMigrations(db);
  for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
    const now = (yield* Schema.decodeUnknownEffect(Columns)(db.raw.prepare(`SELECT name FROM pragma_table_info('${table}')`).all())).map((c) => c.name);
    expect(now, table).toEqual(expect.arrayContaining([...columns]));
  }
})));
