import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowScheduleRow } from "../../lib/types";
import { factoryRow } from "../../testing/fixtures";
import { lastInWords, nextInWords, nextOf, obstacleInWords } from "./schedule-row-words";

/** Monday, 6 in the morning. */
const now = Date.parse("2026-12-21T06:00:00.000Z");
const at = "2026-12-21T07:00:00.000Z";
const row = (over: Partial<WorkflowScheduleRow> = {}): WorkflowScheduleRow => ({
  id: "sch-1", name: "Tides", factory_id: "articles", queue_id: "default", arm_id: "auto", cron_expr: "0 7 * * *", timezone: "Europe/London", status: "active", overlap_policy: "skip",
  batch_size: 1, priority: "normal", payload_json: "{}", next_run_at: at, last_run_at: "2026-12-21T04:00:00.000Z", last_run_id: "run_1", total_runs: 4, skipped_runs: 0, buffered_pending: 0,
  last_error: null, created_at: at, updated_at: at, upcomingRuns: [at], lastRuns: [], obstacle: null, ...over,
});
const ran = (...statuses: ReadonlyArray<string>) =>
  lastInWords(row({ lastRuns: statuses.map((status, index) => ({ id: `run_${index + 1}`, status, created_at: at, updated_at: at })) }), now);

beforeEach(() => {
  vi.stubEnv("TZ", "Europe/London");
});

describe("when a schedule runs next", () => {
  it("is said as a time from now, and as one on the reader's clock", () => {
    expect(nextOf(row(), now)).toEqual({ text: "Next run in 1 hour", detail: "Today at 07:00" });
    expect(nextInWords(row(), now)).toBe("in 1 hour, today at 07:00");
    expect(nextOf(row({ timezone: "Asia/Tokyo", next_run_at: "2026-12-21T22:00:00.000Z" }), now)).toEqual({ text: "Next run in 16 hours", detail: "Today at 22:00, your time" });
    // Another zone whose clock says the same needs no more words.
    expect(nextOf(row({ timezone: "Europe/Lisbon" }), now).detail).toBe("Today at 07:00");
  });

  it("is any moment when it is due, and never while it is off or something has to be put right first", () => {
    expect(nextOf(row({ next_run_at: "2026-12-21T06:00:00.000Z" }), now)).toEqual({ text: "Next run any moment now" });
    expect(nextInWords(row({ next_run_at: "2026-12-21T05:59:58.000Z" }), now)).toBe("any moment now");
    expect(nextOf(row({ status: "paused" }), now)).toEqual({ text: "Off" });
    for (const kind of ["timing", "factory", "values"] as const) expect(nextOf(row({ obstacle: { kind, message: "It cannot run" } }), now)).toEqual({ text: "No next run" });
    // These pass by themselves.
    for (const kind of ["skipping", "waiting", "missed"] as const) expect(nextOf(row({ obstacle: { kind, message: "Not yet" } }), now)).toMatchObject({ text: "Next run in 1 hour" });
  });
});

describe("what stands in the way of a schedule", () => {
  it("is what its runs need, called as the form calls it, or else what the control plane says", () => {
    const needy = factoryRow("articles", {
      inputFields: [{ key: "topic", label: "Topic", type: "string", isRequired: true }, { key: "wordCount", label: "Word Count", type: "number", isRequired: true }],
    });
    const message = "What it starts its runs with does not fit";
    const misfit = (payloadJson: string) => row({ payload_json: payloadJson, obstacle: { kind: "values", message } });
    expect(obstacleInWords(misfit("{}"), needy)).toBe('Its runs need a value for "Topic" and "Word count"');
    expect(obstacleInWords(misfit('{"topic":"Tides"}'), needy)).toBe('Its runs need a value for "Word count"');
    // All of it is there, but something in it is wrong.
    expect(obstacleInWords(misfit('{"topic":"Tides","wordCount":"many"}'), needy)).toBe(message);
    expect(obstacleInWords(misfit("{}"), undefined)).toBe(message);
    expect(obstacleInWords(row({ obstacle: { kind: "factory", message: "It cannot run" } }), needy)).toBe("It cannot run");
    expect(obstacleInWords(row(), needy)).toBeUndefined();
  });
});

describe("how a schedule went last", () => {
  it("is said for one run by what became of it", () => {
    expect(ran("passed")).toEqual({ text: "Last run passed", detail: "2 hours ago", tone: "good", runId: "run_1" });
    expect(ran("failed")).toMatchObject({ text: "Last run failed", tone: "bad" });
    expect(ran("waiting-human-review")).toMatchObject({ text: "Last run waits for your review", tone: "waits" });
    expect(ran("running")).toMatchObject({ text: "Last run is still going", tone: "busy" });
    expect(ran("something-new")).toMatchObject({ text: "Last run is something-new", tone: "none" });
  });

  it("is said for several by how many of each there are, and leads to the one to look at", () => {
    expect(ran("passed", "passed", "passed")).toMatchObject({ text: "Last 3 runs passed", tone: "good", runId: "run_3" });
    expect(ran("passed", "failed", "passed")).toMatchObject({ text: "Last 3 runs: 2 passed, 1 failed", tone: "bad", runId: "run_2" });
    expect(ran("passed", "waiting-human-review", "running")).toMatchObject({ text: "Last 3 runs: 1 passed, 1 waits for your review, 1 is still going", tone: "waits", runId: "run_2" });
  });

  it("never lie ahead, also when one started since the clock of the page moved on last", () => {
    expect(lastInWords(row({ last_run_at: new Date(now + 20_000).toISOString() }), now).detail).toBe("just now");
  });

  it("is nothing before the first, and only the run when an older control plane says no more", () => {
    expect(lastInWords(row({ last_run_at: null, last_run_id: null }), now)).toEqual({ text: "Not run yet", tone: "none" });
    const { lastRuns, ...older } = row();
    expect(lastRuns).toEqual([]);
    expect(lastInWords(older, now)).toEqual({ text: "Last run", detail: "2 hours ago", tone: "none", runId: "run_1" });
    // Its runs were cleared away since.
    expect(lastInWords(row({ last_run_id: "run_9" }), now)).toEqual({ text: "Last run", detail: "2 hours ago", tone: "none" });
  });
});
