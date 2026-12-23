import { describe, expect, it } from "vitest";
import { rowBuilder } from "@factorify/testing";
import { failureOf, openTestDb, run } from "@factorify/testing/testing";
import { makeSpendLedger } from "./ledger";
import { spendEntries } from "./schema";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const anEntry = rowBuilder(spendEntries);

describe("the summary of what was spent", () => {
  it("is nothing over no entries", async () => {
    const { db } = openTestDb(spendEntries);
    expect(await run(makeSpendLedger(db).summary(NOW))).toEqual({ dailyUtcMillicents: 0, totalMillicents: 0, byProvider: [] });
  });

  it("counts only billed calls in the totals, the day's from UTC midnight on, and every kind by provider, the most first", async () => {
    const { db } = openTestDb(spendEntries);
    const entries = [
      ["fal", "billed", 5, "2026-06-01T00:00:00.000Z"],
      ["fal", "billed", 30, "2026-05-31T23:59:59.999Z"],
      ["claude", "subscription-equivalent", 900, "2026-06-01T10:00:00.000Z"],
      ["claude", "billed", 1, "2026-06-01T10:00:00.000Z"],
      ["free", "billed", 0, "2026-06-01T10:00:00.000Z"],
    ] as const;
    for (const [provider_id, cost_kind, millicents, created_at] of entries) {
      db.insert(spendEntries).values(anEntry({ provider_id, cost_kind, millicents, created_at })).run();
    }
    expect(await run(makeSpendLedger(db).summary(NOW))).toEqual({
      dailyUtcMillicents: 6,
      totalMillicents: 36,
      byProvider: [
        { provider_id: "claude", cost_kind: "subscription-equivalent", total_millicents: 900 },
        { provider_id: "fal", cost_kind: "billed", total_millicents: 35 },
        { provider_id: "claude", cost_kind: "billed", total_millicents: 1 },
        { provider_id: "free", cost_kind: "billed", total_millicents: 0 },
      ],
    });
  });

  it("is what was billed from one instant until another, for a time", async () => {
    const { db } = openTestDb(spendEntries);
    const entries = [["billed", 1, "09:59"], ["billed", 10, "10:00"], ["subscription-equivalent", 900, "10:30"], ["billed", 100, "10:59"], ["billed", 1000, "11:00"]] as const;
    for (const [cost_kind, millicents, time] of entries) db.insert(spendEntries).values(anEntry({ cost_kind, millicents, created_at: `2026-06-01T${time}:00.000Z` })).run();
    const { billedBetween } = makeSpendLedger(db);
    expect(await run(billedBetween("2026-06-01T10:00:00.000Z", "2026-06-01T11:00:00.000Z"))).toBe(110);
    expect(await run(billedBetween("2026-06-02T10:00:00.000Z", "2026-06-02T11:00:00.000Z"))).toBe(0);
  });

  it("fails as every operation of the control plane does", async () => {
    expect(await failureOf(makeSpendLedger(openTestDb().db).summary(NOW))).toMatchObject({ code: "db_error" });
  });
});
