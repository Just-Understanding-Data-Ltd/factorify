import { Effect, type Scope } from "effect";
import { describe, expect, it, vi } from "vitest";
import { auditLog } from "@domains/audit/schema";
import { createAuditLogFactory } from "@domains/audit/testing";
import { factoryEvents } from "@domains/factory-runs/schema";
import { createFactoryEventsFactory, insertRuns } from "@domains/factory-runs/testing";
import { spendEntries } from "@domains/spend/schema";
import { createSpendEntriesFactory } from "@domains/spend/testing";
import { execute, openUseCaseTestDeps } from "../../platform/testing";

it("says nothing and zeros on the dashboard before there is a run", () => Effect.runPromise(Effect.gen(function* () {
  const { deps } = yield* openUseCaseTestDeps();
  const { output } = yield* execute(deps, "analytics.get", {});
  // All that it shows: an open dashboard asks up to once a second, and whatever is counted besides holds up everybody else.
  expect(output).toEqual({
    bucketCounts: { "human-approval": 0, unjudged: 0, "in-flight": 0, queued: 0, paused: 0, passed: 0, all: 0 },
    scoreBuckets: [],
    hourlyThroughput: [],
  });
})));

it("counts only billed calls in the spend totals, and every kind by provider, the most first", () => Effect.runPromise(Effect.gen(function* () {
  const { db, deps } = yield* openUseCaseTestDeps();
  const summary = () => execute(deps, "spend.get", {}).pipe(Effect.map(({ output }) => output));
  expect(yield* summary()).toMatchObject({ summary: { dailyUtcMillicents: 0, totalMillicents: 0, byProvider: [] } });

  const now = new Date().toISOString();
  for (const [provider_id, cost_kind, millicents, created_at] of [
    ["fal", "billed", 5, now],
    ["fal", "billed", 30, "2026-01-01T00:00:00.000Z"],
    ["claude", "subscription-equivalent", 900, now],
  ] as const) {
    db.orm.insert(spendEntries).values(createSpendEntriesFactory({ provider_id, cost_kind, millicents, created_at })).run();
  }
  expect(yield* summary()).toMatchObject({
    summary: {
      dailyUtcMillicents: 5,
      totalMillicents: 35,
      byProvider: [
        { provider_id: "claude", cost_kind: "subscription-equivalent", total_millicents: 900 },
        { provider_id: "fal", cost_kind: "billed", total_millicents: 35 },
      ],
    },
  });
})));

it("gives at most 200 runs or audit entries at a time, however many are asked for", () => Effect.runPromise(Effect.gen(function* () {
  const { db, deps } = yield* openUseCaseTestDeps();
  for (let n = 0; n <= 200; n += 1) {
    insertRuns(db.orm, { id: `r${n}` });
    db.orm.insert(auditLog).values(createAuditLogFactory({ id: `a${n}` })).run();
  }
  const runs = yield* execute(deps, "runs.list", { limit: 500 });
  expect(runs.output).toMatchObject({ runs: { length: 200 }, hasMore: true, totalCount: 201 });
  const entries = yield* execute(deps, "audit.list", { limit: 500 });
  expect(entries.output).toMatchObject({ items: { length: 200 }, hasMore: true });
})));

describe("what came of the runs in a range of days", () => {
  const LONDON = { timeZone: "Europe/London" };
  const today = { from: "2026-12-23", to: "2026-12-23", ...LONDON };
  const yesterday = { compareFrom: "2026-12-22", compareTo: "2026-12-22" };

  /** A control plane at twenty to two in the afternoon of 23 December, with these events in its log and these bills. */
  const open = (events: ReadonlyArray<readonly [type: string, at: string, rubricScore?: number]>, bills: ReadonlyArray<readonly [at: string, millicents: number]> = []) =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-23T13:40:00.000Z") });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const { db, deps } = yield* openUseCaseTestDeps();
      for (const [event_type, occurred_at, rubricScore] of events) {
        db.orm.insert(factoryEvents).values(createFactoryEventsFactory({ event_type, occurred_at, run_id: "r1", factory_id: "f1", payload_json: JSON.stringify({ rubricScore: rubricScore ?? null }) })).run();
      }
      for (const [created_at, millicents] of bills) db.orm.insert(spendEntries).values(createSpendEntriesFactory({ cost_kind: "billed", millicents, created_at })).run();
      return { db, ask: (input: object) => execute(deps, "analytics.outcomes", input).pipe(Effect.map(({ output }) => output)) };
    });
  const check = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));

  it("has a step for every hour of a day, and the figures of all of it", () => check(Effect.gen(function* () {
    const { ask } = yield* open(
      [["run_passed", "2026-12-23T09:10:00.000Z"], ["run_passed", "2026-12-23T09:50:00.000Z"], ["run_rejected", "2026-12-23T11:00:00.000Z"], ["run_stage_completed", "2026-12-23T09:05:00.000Z", 70], ["run_stage_completed", "2026-12-23T11:05:00.000Z", 90]],
      [["2026-12-23T09:00:00.000Z", 500], ["2026-12-22T09:00:00.000Z", 7]],
    );
    const answer = yield* ask(today);
    expect(answer).toMatchObject({
      by: "hour",
      until: "2026-12-23T13:40:00.000Z",
      passMarks: [85],
      compared: null,
      range: { passed: 2, failed: 1, scores: { count: 2, average: 80, lowest: 70, highest: 90 }, spentMillicents: 500, end: "2026-12-24T00:00:00.000Z", steps: { length: 24 } },
    });
    expect(answer).toHaveProperty("range.steps.9", { start: "2026-12-23T09:00:00.000Z", passed: 2, failed: 0, scores: { count: 1, average: 70, lowest: 70, highest: 70 }, spentMillicents: 500 });
    // Nothing happened, and it is there all the same.
    expect(answer).toHaveProperty("range.steps.10", { start: "2026-12-23T10:00:00.000Z", passed: 0, failed: 0, scores: null, spentMillicents: 0 });
  })));

  it("holds a day that is not over against as much of the day before, whose own steps are whole", () => check(Effect.gen(function* () {
    const { ask } = yield* open([["run_passed", "2026-12-22T13:39:00.000Z"], ["run_passed", "2026-12-22T13:41:00.000Z"], ["run_failed", "2026-12-22T20:00:00.000Z"]], [["2026-12-22T13:39:00.000Z", 3], ["2026-12-22T13:41:00.000Z", 4]]);
    const answer = yield* ask({ ...today, ...yesterday });
    expect(answer).toMatchObject({ compared: { passed: 1, failed: 0, spentMillicents: 3, end: "2026-12-23T00:00:00.000Z" } });
    expect(answer).toHaveProperty("compared.steps.13", { start: "2026-12-22T13:00:00.000Z", passed: 2, failed: 0, scores: null, spentMillicents: 7 });
    expect(answer).toHaveProperty("compared.steps.20.failed", 1);
  })));

  it("counts all of the compared days once the range is over", () => check(Effect.gen(function* () {
    const { ask } = yield* open([["run_failed", "2026-12-21T23:59:59.999Z"], ["run_passed", "2026-12-22T00:00:00.000Z"]]);
    const answer = yield* ask({ from: "2026-12-22", to: "2026-12-22", compareFrom: "2026-12-21", compareTo: "2026-12-21", ...LONDON });
    expect(answer).toMatchObject({ until: "2026-12-23T00:00:00.000Z", range: { passed: 1, failed: 0 }, compared: { passed: 0, failed: 1 } });
  })));

  it("begins its days where the reader's do", () => check(Effect.gen(function* () {
    const { ask } = yield* open([["run_passed", "2026-12-22T19:00:00.000Z"]]);
    expect(yield* ask({ ...today, timeZone: "Asia/Kolkata" })).toMatchObject({ range: { passed: 1, steps: { 0: { start: "2026-12-22T18:30:00.000Z", passed: 1 } } } });
    expect(yield* ask(today)).toMatchObject({ range: { passed: 0 } });
  })));

  it("begins all time on the day of the first run, and today without one", () => check(Effect.gen(function* () {
    const { db, ask } = yield* open([]);
    const allTime = { to: "2026-12-23", ...LONDON };
    expect(yield* ask(allTime)).toMatchObject({ by: "hour", range: { steps: { length: 24, 0: { start: "2026-12-23T00:00:00.000Z" } } } });
    insertRuns(db.orm, { created_at: "2026-12-01T23:30:00.000Z" });
    expect(yield* ask(allTime)).toMatchObject({ by: "day", range: { steps: { length: 23, 0: { start: "2026-12-01T00:00:00.000Z" } } } });
    expect(yield* ask({ ...allTime, timeZone: "Asia/Kolkata" })).toMatchObject({ range: { steps: { length: 22, 0: { start: "2026-12-01T18:30:00.000Z" } } } });
  })));

  it("refuses a time zone that it does not know, days that are none, and more steps than a line can show", () => check(Effect.gen(function* () {
    const { ask } = yield* open([]);
    const refusal = (input: object) => ask({ ...today, ...input }).pipe(Effect.flip, Effect.map(({ code, message }) => `${code}: ${message}`));
    expect(yield* refusal({ timeZone: "Europe/Atlantis" })).toBe('bad_request: No time zone is called "Europe/Atlantis". Give one such as Europe/London.');
    expect(yield* refusal({ from: "2026-02-31" })).toContain("Give a day of the calendar, such as 2026-12-17");
    expect(yield* refusal({ from: "2026-12-24" })).toBe("bad_request: The range ends before it begins.");
    expect(yield* refusal({ compareFrom: "2026-12-22" })).toBe("bad_request: Give both compareFrom and compareTo, or neither.");
    expect(yield* refusal({ from: "1700-01-01" })).toBe("bad_request: That is more than 1000 steps. Ask for fewer days.");
    // The steps are those of the range, so a long time to compare a day with is as much too long.
    expect(yield* refusal({ compareFrom: "2020-01-01", compareTo: "2026-12-22" })).toBe("bad_request: That is more than 1000 steps. Ask for fewer days.");
  })));
});
