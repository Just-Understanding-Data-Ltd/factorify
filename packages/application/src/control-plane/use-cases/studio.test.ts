import { Effect } from "effect";
import { expect, it } from "vitest";
import { spendEntries } from "@domains/spend/schema";
import { createSpendEntriesFactory } from "@domains/spend/testing";
import { execute, openUseCaseTestDeps } from "./testing";

it("says nothing and zeros on the dashboard before there is a run", () => Effect.runPromise(Effect.gen(function* () {
  const { db, deps } = yield* openUseCaseTestDeps();
  const { output } = yield* execute(deps, "analytics.get", {});
  expect(output).toMatchObject({
    statusCounts: [],
    stageCounts: [],
    bucketCounts: { "human-approval": 0, unjudged: 0, "in-flight": 0, queued: 0, paused: 0, passed: 0, all: 0 },
    scoreBuckets: [],
    hourlyThroughput: [],
  });
  yield* db.close();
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
  yield* db.close();
})));
