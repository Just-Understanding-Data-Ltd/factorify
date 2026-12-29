import { describe, expect, it, vi } from "@effect/vitest";
import { Effect, type Scope } from "effect";
import { auditLog } from "@domains/audit/schema";
import { createAuditLogFactory } from "@domains/audit/testing";
import { factoryEvents } from "@domains/factory-runs/schema";
import { createFactoryEventsFactory, insertRuns } from "@domains/factory-runs/testing";
import { spendEntries } from "@domains/spend/schema";
import { createSpendEntriesFactory } from "@domains/spend/testing";
import { execute, openUseCaseTestDeps } from "../../platform/testing";
import { getOutcomes, getThroughput } from "./use-cases";

it.effect("says nothing and zeros on the dashboard before there is a run", () => Effect.gen(function* () {
  const { deps } = yield* openUseCaseTestDeps();
  const { output } = yield* execute(deps, "analytics.get", {});
  // All that it shows: an open dashboard asks up to once a second, and whatever is counted besides holds up everybody else.
  expect(output).toEqual({
    bucketCounts: { "human-approval": 0, unjudged: 0, "in-flight": 0, queued: 0, paused: 0, passed: 0, all: 0 },
  });
}));

it.effect("counts only billed calls in the spend totals, and every kind by provider, the most first", () => Effect.gen(function* () {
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
}));

it.effect("gives at most 200 runs or audit entries at a time, however many are asked for", () => Effect.gen(function* () {
  const { db, deps } = yield* openUseCaseTestDeps();
  for (let n = 0; n <= 200; n += 1) {
    insertRuns(db.orm, { id: `r${n}` });
    db.orm.insert(auditLog).values(createAuditLogFactory({ id: `a${n}` })).run();
  }
  const runs = yield* execute(deps, "runs.list", { limit: 500 });
  expect(runs.output).toMatchObject({ runs: { length: 200 }, hasMore: true, totalCount: 201 });
  const entries = yield* execute(deps, "audit.list", { limit: 500 });
  expect(entries.output).toMatchObject({ items: { length: 200 }, hasMore: true });
}));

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
        db.orm.insert(factoryEvents).values(createFactoryEventsFactory({ event_type, occurred_at, source: "control-plane", run_id: "r1", factory_id: "f1", payload_json: JSON.stringify({ rubricScore: rubricScore ?? null }) })).run();
      }
      for (const [created_at, millicents] of bills) db.orm.insert(spendEntries).values(createSpendEntriesFactory({ cost_kind: "billed", millicents, created_at })).run();
      return { db, ask: (input: object) => execute(deps, "analytics.outcomes", input).pipe(Effect.map(({ output }) => output)) };
    });
  const check = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) => Effect.scoped(body);

  it.live("has a step for every hour of a day, and the figures of all of it", () => check(Effect.gen(function* () {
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

  it.live("holds a day that is not over against as much of the day before, whose own steps are whole", () => check(Effect.gen(function* () {
    const { ask } = yield* open([["run_passed", "2026-12-22T13:39:00.000Z"], ["run_passed", "2026-12-22T13:41:00.000Z"], ["run_failed", "2026-12-22T20:00:00.000Z"]], [["2026-12-22T13:39:00.000Z", 3], ["2026-12-22T13:41:00.000Z", 4]]);
    const answer = yield* ask({ ...today, ...yesterday });
    expect(answer).toMatchObject({ compared: { passed: 1, failed: 0, spentMillicents: 3, end: "2026-12-23T00:00:00.000Z" } });
    expect(answer).toHaveProperty("compared.steps.13", { start: "2026-12-22T13:00:00.000Z", passed: 2, failed: 0, scores: null, spentMillicents: 7 });
    expect(answer).toHaveProperty("compared.steps.20.failed", 1);
  })));

  it.live("counts all of the compared days once the range is over", () => check(Effect.gen(function* () {
    const { ask } = yield* open([["run_failed", "2026-12-21T23:59:59.999Z"], ["run_passed", "2026-12-22T00:00:00.000Z"]]);
    const answer = yield* ask({ from: "2026-12-22", to: "2026-12-22", compareFrom: "2026-12-21", compareTo: "2026-12-21", ...LONDON });
    expect(answer).toMatchObject({ until: "2026-12-23T00:00:00.000Z", range: { passed: 1, failed: 0 }, compared: { passed: 0, failed: 1 } });
  })));

  it.live("begins its days where the reader's do", () => check(Effect.gen(function* () {
    const { ask } = yield* open([["run_passed", "2026-12-22T19:00:00.000Z"]]);
    expect(yield* ask({ ...today, timeZone: "Asia/Kolkata" })).toMatchObject({ range: { passed: 1, steps: { 0: { start: "2026-12-22T18:30:00.000Z", passed: 1 } } } });
    expect(yield* ask(today)).toMatchObject({ range: { passed: 0 } });
  })));

  it.live("begins all time on the day of the first run, and today without one", () => check(Effect.gen(function* () {
    const { db, ask } = yield* open([]);
    const allTime = { to: "2026-12-23", ...LONDON };
    expect(yield* ask(allTime)).toMatchObject({ by: "hour", range: { steps: { length: 24, 0: { start: "2026-12-23T00:00:00.000Z" } } } });
    insertRuns(db.orm, { created_at: "2026-12-01T23:30:00.000Z" });
    expect(yield* ask(allTime)).toMatchObject({ by: "day", range: { steps: { length: 23, 0: { start: "2026-12-01T00:00:00.000Z" } } } });
    expect(yield* ask({ ...allTime, timeZone: "Asia/Kolkata" })).toMatchObject({ range: { steps: { length: 22, 0: { start: "2026-12-01T18:30:00.000Z" } } } });
  })));

  it.live("refuses a time zone that it does not know, days that are none, and more steps than a line can show", () => check(Effect.gen(function* () {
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

describe("how much work went through each factory in a range of days", () => {
  const LONDON = { timeZone: "Europe/London" };
  const today = { to: "2026-12-23", ...LONDON };

  /** A line of the log as the state machine writes one when a run goes from one status to another. */
  const change = (run_id: string, factory_id: string, event_type: string, occurred_at: string, toStatus: string | null = null) =>
    createFactoryEventsFactory({ event_type, occurred_at, source: "control-plane", run_id, factory_id, payload_json: JSON.stringify({ toStatus }) });

  /** A control plane at twenty to two in the afternoon of 23 December, in whose log a run of each of two factories passed on each of two days. */
  const open = Effect.gen(function* () {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-23T13:40:00.000Z") });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
    const { db, deps } = yield* openUseCaseTestDeps();
    for (const [day, minutes] of [["22", 10], ["23", 40]] as const) {
      for (const factory of ["kites", "lanterns"]) {
        const run = `${factory}-${day}`;
        const at = (minute: number) => `2026-12-${day}T09:${String(minute).padStart(2, "0")}:00.000Z`;
        db.orm.insert(factoryEvents).values([change(run, factory, "run_created", at(0)), change(run, factory, "run_claimed", at(5), "running"), change(run, factory, "run_passed", at(5 + minutes), "passed")]).run();
      }
    }
    // Late on the day before, a run of one of them failed.
    db.orm.insert(factoryEvents).values([change("late", "kites", "run_claimed", "2026-12-22T20:00:00.000Z", "running"), change("late", "kites", "run_failed", "2026-12-22T20:10:00.000Z", "failed")]).run();
    insertRuns(db.orm, { id: "waits", factory_id: "kites", status: "queued", updated_at: "2026-12-23T13:00:00.000Z" });
    return { deps, ask: (input: object) => execute(deps, "analytics.throughput", { ...today, ...input }).pipe(Effect.map(({ output }) => output)) };
  });

  it.live("has a step for every hour of a day for each factory and for all, and what waits now", () => Effect.scoped(Effect.gen(function* () {
    const { ask } = yield* open;
    const answer = yield* ask({});
    expect(answer).toMatchObject({
      by: "hour",
      until: "2026-12-23T13:40:00.000Z",
      all: { now: { queued: 1, running: 0, longestQueuedSince: "2026-12-23T13:00:00.000Z" }, range: { started: 2, finished: 2, passed: 2, failed: 0, end: "2026-12-24T00:00:00.000Z", steps: { length: 24 }, took: { count: 2, medianMs: 2_700_000 } }, compared: null },
      factories: [
        { factoryId: "kites", now: { queued: 1 }, range: { passed: 1, took: { medianMs: 2_700_000 }, waited: { medianMs: 300_000 }, steps: { length: 24 }, workflowSteps: [], failures: [] }, compared: null },
        { factoryId: "lanterns", now: { queued: 0, longestQueuedSince: null }, range: { passed: 1 }, compared: null },
      ],
    });
    expect(answer).toHaveProperty("all.range.steps.9", { start: "2026-12-23T09:00:00.000Z", started: 2, finished: 2, finishedPerHour: 2, passed: 2, failed: 0, calledOff: 0, took: { count: 2, medianMs: 2_700_000, p90Ms: 2_700_000 }, waited: { count: 2, medianMs: 300_000, p90Ms: 300_000 } });
    // Nothing happened, and it is there all the same. An hour that has yet to come has no rate.
    expect(answer).toHaveProperty("all.range.steps.10", { start: "2026-12-23T10:00:00.000Z", started: 0, finished: 0, finishedPerHour: 0, passed: 0, failed: 0, calledOff: 0, took: null, waited: null });
    expect(answer).toHaveProperty("all.range.steps.14.finishedPerHour", null);
  })));

  it.live("holds a day against as much of the day before, which shows who became slower and who failed", () => Effect.scoped(Effect.gen(function* () {
    const { ask } = yield* open;
    const answer = yield* ask({ compareFrom: "2026-12-22", compareTo: "2026-12-22" });
    // The failure of the evening before is later in its day than now is in this one.
    expect(answer).toMatchObject({
      all: { range: { took: { medianMs: 2_700_000 } }, compared: { passed: 2, failed: 0, took: { medianMs: 900_000 }, end: "2026-12-23T00:00:00.000Z" } },
      factories: [{ factoryId: "kites", range: { took: { medianMs: 2_700_000 } }, compared: { took: { medianMs: 900_000 }, failed: 0, failures: [] } }, { factoryId: "lanterns" }],
    });
    expect(answer).toHaveProperty("factories.0.compared.steps.20.failed", 1);
  })));

  it.live("counts what passed and what failed as analytics.outcomes does", () => Effect.scoped(Effect.gen(function* () {
    const { deps } = yield* open;
    for (const day of ["2026-12-22", "2026-12-23"]) {
      const days = { from: day, to: day, ...LONDON };
      const [throughput, counted] = [yield* getThroughput.run(deps, days), yield* getOutcomes.run(deps, days)];
      const figures = ({ passed, failed }: { readonly passed: number; readonly failed: number }) => [passed, failed];
      expect(figures(throughput.all.range), day).toEqual(figures(counted.range));
      expect(throughput.all.range.steps.map(figures)).toEqual(counted.range.steps.map(figures));
    }
    expect((yield* getThroughput.run(deps, { from: "2026-12-22", to: "2026-12-22", ...LONDON })).all.range).toMatchObject({ passed: 2, failed: 1 });
  })));

  it.live("tells it by the day when asked or for more than two days, and of one factory alone", () => Effect.scoped(Effect.gen(function* () {
    const { ask } = yield* open;
    expect(yield* ask({ from: "2026-12-22", by: "day", factoryId: "lanterns" })).toMatchObject({
      by: "day",
      all: { now: { queued: 0 }, range: { passed: 2, steps: [{ start: "2026-12-22T00:00:00.000Z", passed: 1, finishedPerHour: 1 / 24 }, { start: "2026-12-23T00:00:00.000Z", passed: 1 }] } },
      factories: [{ factoryId: "lanterns" }],
    });
    expect(yield* ask({ from: "2026-12-21" })).toMatchObject({ by: "day", all: { range: { steps: { length: 3 } } } });
  })));

  it.live("refuses a time zone that it does not know, days that are none, and more days than it can follow", () => Effect.scoped(Effect.gen(function* () {
    const { ask } = yield* open;
    const refusal = (input: object) => ask(input).pipe(Effect.flip, Effect.map(({ code, message }) => `${code}: ${message}`));
    expect(yield* refusal({ timeZone: "Europe/Atlantis" })).toBe('bad_request: No time zone is called "Europe/Atlantis". Give one such as Europe/London.');
    expect(yield* refusal({ from: "2026-12-24" })).toBe("bad_request: The range ends before it begins.");
    expect(yield* refusal({ compareFrom: "2026-12-22" })).toBe("bad_request: Give both compareFrom and compareTo, or neither.");
    expect(yield* refusal({ from: "2026-12-01", by: "hour" })).toBe("bad_request: By the hour, ask for at most 7 days.");
    expect(yield* refusal({ from: "2026-01-01" })).toBe("bad_request: By the day, ask for at most 92 days.");
    expect(yield* refusal({ by: "week" })).toContain("bad_request");
  })));
});
