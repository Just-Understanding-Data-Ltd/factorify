import { expect, it } from "vitest";
import { selectExpiredSqliteBackups } from "./backup-retention";

it("keeps the newest backup of 24 hours and of 30 days, and never lists another file", () => {
  const entries: Array<{ key: string; lastModifiedIso: string }> = [];
  // 40 hourly backups across 40 days (1 per day -> should keep 30 daily + 24 hourly overlap = 30, expire 10 oldest)
  for (let d = 1; d <= 40; d += 1) {
    const iso = new Date(Date.UTC(2026, 0, d, 12, 0, 0)).toISOString();
    entries.push({ key: `backups/sqlite/factorify-${iso}.db`, lastModifiedIso: iso });
  }
  // Unrelated prefix must never be expired
  entries.push({ key: "artifacts/run-1/final.mp4", lastModifiedIso: "2020-01-01T00:00:00.000Z" });
  entries.push({ key: "runs/run-1/attempt-1/export.db", lastModifiedIso: "2020-01-01T00:00:00.000Z" });

  const expired = selectExpiredSqliteBackups(entries);
  expect(expired.length).toBe(10);
  expect(expired.every((k) => k.startsWith("backups/sqlite/"))).toBe(true);
});
