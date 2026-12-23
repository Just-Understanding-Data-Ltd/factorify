import { describe, expect, it } from "vitest";
import { selectExpiredSqliteBackups } from "./r2-retention";
import { parseListObjectsV2Page } from "./r2-s3";

describe("R2 SQLite backup retention and bucket listing", () => {
  it("enforces distinct-bucket 24 hourly + 30 daily R2 SQLite backup retention and XML listing", () => {
    const entries: Array<{ key: string; lastModifiedIso: string }> = [];
    // 40 hourly backups across 40 days (1 per day -> should keep 30 daily + 24 hourly overlap = 30, expire 10 oldest)
    for (let d = 1; d <= 40; d += 1) {
      const iso = new Date(Date.UTC(2026, 0, d, 12, 0, 0)).toISOString();
      entries.push({ key: `backups/sqlite/factorify-${iso}.db`, lastModifiedIso: iso });
    }
    // Unrelated prefix must never be expired
    entries.push({ key: "artifacts/run-1/final.mp4", lastModifiedIso: "2020-01-01T00:00:00.000Z" });
    entries.push({ key: "runs/run-1/attempt-1/export.db", lastModifiedIso: "2020-01-01T00:00:00.000Z" });

    const expired = selectExpiredSqliteBackups(entries, { hourly: 24, daily: 30 });
    expect(expired.length).toBe(10);
    expect(expired.every((k) => k.startsWith("backups/sqlite/"))).toBe(true);

    const parsed = parseListObjectsV2Page(
      `<ListBucketResult><Contents><Key>backups/sqlite/a.db</Key><LastModified>2026-12-20T01:00:00.000Z</LastModified><Size>1234</Size></Contents></ListBucketResult>`,
    );
    expect(parsed.objects).toEqual([{ key: "backups/sqlite/a.db", lastModifiedIso: "2026-12-20T01:00:00.000Z", size: 1234 }]);
  });

  it("keeps the newest copy of each hour and day it is told to, when there are several an hour", () => {
    const at = (iso: string) => ({ key: `backups/sqlite/${iso}.db`, lastModifiedIso: `${iso}:00.000Z` });
    const entries = ["2026-12-21T23:45", "2026-12-22T08:15", "2026-12-22T08:45", "2026-12-23T09:00", "2026-12-23T09:15"].map(at);
    const kept = (keep: { readonly hourly: number; readonly daily: number }) => {
      const expired = selectExpiredSqliteBackups(entries, keep);
      return entries.map(({ key }) => key).filter((key) => !expired.includes(key));
    };
    expect(kept({ hourly: 2, daily: 1 })).toEqual(["2026-12-22T08:45", "2026-12-23T09:15"].map((iso) => at(iso).key));
    expect(kept({ hourly: 1, daily: 3 })).toEqual(["2026-12-21T23:45", "2026-12-22T08:45", "2026-12-23T09:15"].map((iso) => at(iso).key));
  });

  it("parses a truncated ListObjectsV2 page and its continuation token", () => {
    const page = parseListObjectsV2Page(
      "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok&amp;2</NextContinuationToken><Contents><Key>backups/sqlite/a.db</Key><LastModified>2026-12-21T00:00:00Z</LastModified><Size>99</Size></Contents></ListBucketResult>",
    );
    expect(page.isTruncated).toBe(true);
    expect(page.nextContinuationToken).toBe("tok&2");
  });
});
