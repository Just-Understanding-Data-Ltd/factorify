import { describe, expect, it } from "vitest";
import { selectExpiredSqliteBackups } from "./r2-retention";
import { parseListObjectsV2Page } from "./r2-s3";

describe("R2 SQLite backup retention and bucket listing", () => {
  it("expires all but the latest database backups, and nothing else in the bucket", () => {
    const at = (iso: string) => ({ key: `backups/sqlite/factorify-${iso}.db`, lastModifiedIso: `${iso}:00.000Z` });
    const days = ["2026-12-22T09:00", "2026-12-19T09:00", "2026-12-23T09:00", "2026-12-20T09:00", "2026-12-23T08:59"];
    const others = ["artifacts/run-1/final.mp4", "runs/run-1/attempt-1/export.db", "backups/sqlite/notes.txt"].map((key) => ({ key, lastModifiedIso: "2020-01-01T00:00:00.000Z" }));
    const entries = [...others, ...days.map(at)];
    expect(selectExpiredSqliteBackups(entries, 3)).toEqual([at("2026-12-19T09:00").key, at("2026-12-20T09:00").key]);
    expect(selectExpiredSqliteBackups(entries, 1)).toHaveLength(4);
    expect(selectExpiredSqliteBackups(entries, 5)).toEqual([]);
  });

  it("reads a page of what is in the bucket", () => {
    const parsed = parseListObjectsV2Page(
      `<ListBucketResult><Contents><Key>backups/sqlite/a.db</Key><LastModified>2026-12-20T01:00:00.000Z</LastModified><Size>1234</Size></Contents></ListBucketResult>`,
    );
    expect(parsed.objects).toEqual([{ key: "backups/sqlite/a.db", lastModifiedIso: "2026-12-20T01:00:00.000Z", size: 1234 }]);
  });

  it("parses a truncated ListObjectsV2 page and its continuation token", () => {
    const page = parseListObjectsV2Page(
      "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok&amp;2</NextContinuationToken><Contents><Key>backups/sqlite/a.db</Key><LastModified>2026-12-21T00:00:00Z</LastModified><Size>99</Size></Contents></ListBucketResult>",
    );
    expect(page.isTruncated).toBe(true);
    expect(page.nextContinuationToken).toBe("tok&2");
  });
});
