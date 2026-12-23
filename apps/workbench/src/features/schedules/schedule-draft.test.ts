import { describe, expect, it } from "vitest";
import { type StartField, startFieldsOf, startOf, withField, withText, withWay } from "../../lib/start-values";
import type { WorkflowScheduleRow } from "../../lib/types";
import { factories, factoryRow } from "../../testing/fixtures";
import { changesIn, freeName, withFactory } from "./run-target";
import { draftOf, fieldsIn, newDraft, readDraft, restInWords, type ScheduleDraft } from "./schedule-draft";
import { NEW_TIMING, repeating } from "./timing-choice";

const at = "2026-12-21T07:00:00.000Z";
const saved: WorkflowScheduleRow = {
  id: "sch-1", name: "Tides", factory_id: "articles", queue_id: "slow", arm_id: "arm-2", cron_expr: "0 7 * * MON-FRI", timezone: "Europe/London", status: "active",
  overlap_policy: "buffer_one", batch_size: 3, priority: "high", payload_json: '{"topic": "Tides"}', next_run_at: at, last_run_at: at, last_run_id: "run_1", total_runs: 4,
  skipped_runs: 1, buffered_pending: 0, last_error: null, created_at: at, updated_at: at, upcomingRuns: [at],
};
const [articles] = factories;
const count: StartField = { key: "count", label: "Count", type: "number", isRequired: false };
const topic: StartField = { key: "topic", label: "Topic", type: "string", isRequired: true };
const pages: StartField = { key: "pages", label: "Pages", type: "number", isRequired: true };
/** Its runs cannot do without these. */
const letters = factoryRow("letters", { name: "Letters", inputFields: [topic, pages, { ...count, key: "words", label: "Words" }] });

const read = (draft: ScheduleDraft, saved: WorkflowScheduleRow | null = null) => readDraft(draft, { factory: articles, suggestedName: "Articles", saved });
const lacks = (draft: ScheduleDraft) => {
  const answer = read(draft);
  return answer.ok ? undefined : answer.message;
};
/** What is sent once these changes were made to the saved one. */
const sentAfter = (change: Partial<ScheduleDraft>) => {
  const answer = read({ ...draftOf(saved), ...change }, saved);
  return answer.ok ? changesIn(fieldsIn(saved), answer.fields) : answer.message;
};

describe("the form of a schedule", () => {
  it("starts with all that one needs, and with the name that is suggested until one is typed", () => {
    const draft = newDraft(NEW_TIMING, "Europe/London");
    const fields = { name: "Articles", factoryId: "articles", cronExpr: "0 7 * * *", timezone: "Europe/London", batchSize: 1, overlapPolicy: "skip", queueId: "default", armId: "auto", payloadJson: "{}" };
    expect(read(draft)).toEqual({ ok: true, fields });
    expect(read({ ...draft, name: " " })).toEqual({ ok: true, fields });
    expect(read({ ...draft, name: " Tides " })).toEqual({ ok: true, fields: { ...fields, name: "Tides" } });
  });

  it("suggests a name that no other schedule has", () => {
    expect(freeName("Articles", [])).toBe("Articles");
    expect(freeName("Articles", ["articles ", "Clips"])).toBe("Articles 2");
    expect(freeName("Articles", ["Articles", "Articles 2", "Articles 4"])).toBe("Articles 3");
  });

  it("shows what is saved, and sends only what was changed in it", () => {
    expect(read(draftOf(saved))).toEqual({ ok: true, fields: fieldsIn(saved) });
    expect(sentAfter({})).toEqual({});
    expect(sentAfter({ name: "Moons" })).toEqual({ name: "Moons" });
    expect(sentAfter({ timing: { ...draftOf(saved).timing, time: "08:30" }, batchSize: " 4 " })).toEqual({ cronExpr: "30 8 * * 1-5", batchSize: 4 });
    // Looking at the times in another way changes nothing.
    expect(sentAfter({ timing: repeating(draftOf(saved).timing, "weekly") })).toEqual({});
    expect(sentAfter({ start: withField(startOf(saved.payload_json), topic, "") })).toEqual({ payloadJson: "{}" });
  });

  it("lets go of an arm that another factory does not have, and finds it again with its own", () => {
    const elsewhere = withFactory(draftOf(saved), "clips", draftOf(saved));
    expect(elsewhere).toMatchObject({ factoryId: "clips", armId: "auto", queueId: "slow" });
    expect(withFactory(elsewhere, "articles", draftOf(saved))).toEqual(draftOf(saved));
    expect(withFactory(newDraft(NEW_TIMING, "UTC"), "clips", null)).toMatchObject({ factoryId: "clips", armId: "auto" });
  });

  it("says what has to be put right before it can be saved", () => {
    const draft = draftOf(saved);
    expect(lacks({ ...draft, timing: { ...draft.timing, time: "" } })).toBe("Choose a time");
    expect(lacks({ ...draft, timing: { ...draft.timing, repeat: "custom", cronExpr: "0 0 30 2 *" } })).toBe('"0 0 30 2 *" names a day that never comes');
    expect(lacks({ ...draft, timezone: "Mars/Base" })).toBe('There is no time zone "Mars/Base"');
    for (const batchSize of ["", "0", "51", "1.5", "two"]) expect(lacks({ ...draft, batchSize })).toBe("Runs each time: give a whole number from 1 to 50");
    expect(lacks({ ...draft, start: withField(draft.start, count, "a few") })).toBe("Start values: give a number for Count");
    expect(lacks({ ...draft, start: withText(withWay(draft.start, "json"), "{") })).toBe("Start values: the JSON has a mistake");
    // As JSON it is what that says, and the field with the mistake is out of sight.
    expect(lacks({ ...draft, start: withWay(withField(draft.start, count, "a few"), "json") })).toBeUndefined();
  });

  it("asks for what the runs of its factory cannot do without, before anything else about them", () => {
    const start = startOf("{}");
    const answer = (over: Partial<ScheduleDraft>) => readDraft({ ...newDraft(NEW_TIMING, "UTC"), ...over }, { factory: letters, suggestedName: "Letters", saved: null });
    expect(answer({ start })).toEqual({ ok: false, saidAt: "nowhere", message: "Fill in Topic and Pages" });
    const tides = withField(start, topic, "Tides");
    expect(answer({ start: tides })).toMatchObject({ message: "Fill in Pages" });
    // It stands beside the factory, where what is wrong with it is said at once.
    expect(answer({ start: withField(tides, pages, "a few") })).toMatchObject({ ok: false, saidAt: "field" });
    expect(answer({ start: withField(tides, pages, "3") })).toMatchObject({ ok: true, fields: { payloadJson: '{\n  "topic": "Tides",\n  "pages": 3\n}' } });
  });

  it("can be renamed as it is when its factory has come to need more since, or is gone", () => {
    const moons = { ...draftOf(saved), name: "Moons" };
    const renamed = { ok: true, fields: { ...fieldsIn(saved), name: "Moons" } };
    expect(readDraft(moons, { factory: undefined, suggestedName: "Tides", saved })).toEqual(renamed);
    expect(readDraft(moons, { factory: letters, suggestedName: "Tides", saved })).toEqual(renamed);
    // Values that were touched are looked at, and so are those of another factory.
    expect(readDraft({ ...moons, start: withField(moons.start, topic, "Moons") }, { factory: letters, suggestedName: "Tides", saved })).toMatchObject({ message: "Fill in Pages" });
    expect(readDraft({ ...moons, factoryId: "letters" }, { factory: letters, suggestedName: "Tides", saved })).toMatchObject({ message: "Fill in Pages" });
  });

  it("knows where the form says it itself: at a field, at one that is folded away, or nowhere", () => {
    const draft = draftOf(saved);
    const saidAt = (over: Partial<ScheduleDraft>) => {
      const answer = read({ ...draft, ...over });
      return answer.ok ? undefined : answer.saidAt;
    };
    expect(readDraft(newDraft(NEW_TIMING, "UTC"), { factory: undefined, suggestedName: "", saved: null })).toEqual({ ok: false, saidAt: "nowhere", message: "There is no factory to run yet" });
    expect([saidAt({ timezone: "Mars/Base" }), saidAt({ timing: { ...draft.timing, time: "" } })]).toEqual(["field", "field"]);
    expect([saidAt({ batchSize: "0" }), saidAt({ start: withText(draft.start, "{") }), saidAt({ start: withField(draft.start, count, "a few") })]).toEqual(["fold", "fold", "fold"]);
  });

  it("says in one line what is folded away", () => {
    const draft = newDraft(NEW_TIMING, "UTC");
    const words = (what: ScheduleDraft, armName?: string, factory = articles) => restInWords(what, { armName, fields: startFieldsOf(factory) });
    expect(words(draft)).toBe("1 run each time, none while the last one is still going");
    expect(words(draftOf(saved), "warm")).toBe('3 runs each time, waiting while the last ones are still going, in the queue "slow", with the arm "warm", with 1 start value');
    expect(words({ ...draft, batchSize: "", overlapPolicy: "allow" })).toBe("Also while the last one is still going");
    // What the runs cannot do without is not folded away.
    expect(words({ ...draft, start: startOf('{"topic":"Tides","pages":3,"words":400}') }, undefined, letters)).toMatch(/, with 1 start value$/);
  });
});
