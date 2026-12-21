import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeProviderQuotas } from "@tx-agent-kit/agents";
import { runMigrations } from "./migrations";
import { openSqliteDb } from "./sqlite";

describe("provider quota upsert", () => {
  it("keeps the stored reset time, window and floor when an update leaves them out", async () => {
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));
    const repo = makeProviderQuotas(db.orm);

    await Effect.runPromise(
      repo.upsert({
        providerId: "claude",
        weeklyRemainingPct: 80,
        windowRemainingPct: 40,
        weeklyResetAt: "2026-12-28T00:00:00Z",
        reserveFloorPct: 12,
      }),
    );
    const row = await Effect.runPromise(repo.upsert({ providerId: "claude", weeklyRemainingPct: 55 }));

    expect(row.weekly_remaining_pct).toBe(55);
    expect(row.weekly_reset_at).toBe("2026-12-28T00:00:00Z");
    expect(row.window_remaining_pct).toBe(40);
    expect(row.reserve_floor_pct).toBe(12);
    db.raw.close();
  });

  it("gives a new provider a reset time a week out when none is sent", async () => {
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));
    const repo = makeProviderQuotas(db.orm);

    const before = Date.now();
    const row = await Effect.runPromise(repo.upsert({ providerId: "codex", weeklyRemainingPct: 90 }));
    const resetMs = Date.parse(row.weekly_reset_at);
    expect(resetMs).toBeGreaterThanOrEqual(before + 7 * 86_400_000 - 1000);
    expect(row.reserve_floor_pct).toBe(5);
    expect(row.window_remaining_pct).toBeNull();
    db.raw.close();
  });

  it("moves a kept reset time that has passed on to the next weekly reset", async () => {
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));
    const repo = makeProviderQuotas(db.orm);
    const twoWeeksAgo = new Date(Date.now() - 14 * 86_400_000 - 3_600_000).toISOString();
    await Effect.runPromise(repo.upsert({ providerId: "pi", weeklyRemainingPct: 70, weeklyResetAt: twoWeeksAgo }));
    const row = await Effect.runPromise(repo.upsert({ providerId: "pi", weeklyRemainingPct: 60 }));
    const resetMs = Date.parse(row.weekly_reset_at);
    expect(resetMs).toBeGreaterThan(Date.now());
    expect(resetMs).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
    expect((resetMs - Date.parse(twoWeeksAgo)) % (7 * 86_400_000)).toBe(0);
    db.raw.close();
  });
});
