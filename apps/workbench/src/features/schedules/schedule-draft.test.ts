import { describe, expect, it } from "vitest";
import type { WorkflowScheduleRow } from "../../lib/types";
import { factories } from "../../testing/fixtures";
import { changesIn, freeName, withFactory } from "./run-target";
import { draftOf, fieldsIn, newDraft, readDraft, restInWords, type ScheduleDraft } from "./schedule-draft";
import { startOf, withField, withText, withWay } from "./start-values";
import { NEW_TIMING, repeating } from "./timing-choice";

const at = "2026-12-21T07:00:00.000Z";
const saved: WorkflowScheduleRow = {
  id: "sch-1", name: "Tides", factory_id: "articles", queue_id: "slow", arm_id: "arm-2", cron_expr: "0 7 * * MON-FRI", timezone: "Europe/London", status: "active",
  overlap_policy: "buffer_one", batch_size: 3, priority: "high", payload_json: '{"topic": "Tides"}', next_run_at: at, last_run_at: at, last_run_id: "run_1", total_runs: 4,
  skipped_runs: 1, buffered_pending: 0, last_error: null, created_at: at, updated_at: at, upcomingRuns: [at],
};
const [articles] = factories;
const count = { key: "count", label: "Count", type: "number" } as const;

const read = (draft: ScheduleDraft) => readDraft(draft, { factory: articles, suggestedName: "Articles" });
const lacks = (draft: ScheduleDraft) => {
  const answer = read(draft);
  return answer.ok ? undefined : answer.message;
};
/** What is sent once these changes were made to the saved one. */
const sentAfter = (change: Partial<ScheduleDraft>) => {
  const answer = read({ ...draftOf(saved), ...change });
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
    expect(sentAfter({ start: withField(startOf(saved.payload_json), { key: "topic", label: "Topic", type: "string" }, "") })).toEqual({ payloadJson: "{}" });
  });

  it("lets go of a variant that another factory does not have, and finds it again with its own", () => {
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
  });

  it("says which part of the form that is about", () => {
    const draft = draftOf(saved);
    const about = (over: Partial<ScheduleDraft>, factory: typeof articles | undefined = articles) => {
      const answer = readDraft({ ...draft, ...over }, { factory, suggestedName: "" });
      return answer.ok ? undefined : answer.about;
    };
    expect(readDraft(newDraft(NEW_TIMING, "UTC"), { factory: undefined, suggestedName: "" })).toEqual({ ok: false, about: "factory", message: "There is no factory to run yet" });
    expect([about({ timezone: "Mars/Base" }), about({ timing: { ...draft.timing, time: "" } }), about({ batchSize: "0" }), about({})]).toEqual(["when", "when", "rest", undefined]);
  });

  it("can still be changed when its factory is gone", () => {
    expect(readDraft({ ...draftOf(saved), name: "Moons" }, { factory: undefined, suggestedName: "Tides" })).toEqual({ ok: true, fields: { ...fieldsIn(saved), name: "Moons" } });
  });

  it("says in one line what is folded away", () => {
    const draft = newDraft(NEW_TIMING, "UTC");
    expect(restInWords(draft, undefined)).toBe("1 run each time, none while the last one is still going");
    expect(restInWords(draftOf(saved), "warm")).toBe('3 runs each time, waiting while the last ones are still going, in the queue "slow", with the variant "warm", with 1 start value');
    expect(restInWords({ ...draft, batchSize: "", overlapPolicy: "allow" }, undefined)).toBe("Also while the last one is still going");
  });
});
