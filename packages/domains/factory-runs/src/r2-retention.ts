export interface BackupObjectEntry {
  readonly key: string;
  readonly lastModifiedIso: string;
}

export interface BackupRetentionPolicy {
  readonly prefix?: string;
  readonly suffix?: string;
  readonly keepHourly?: number;
  readonly keepDaily?: number;
}

/**
 * Pure distinct-bucket retention selector for SQLite WAL R2 backups:
 * - Restricts strictly to objects matching prefix ("backups/sqlite/") and suffix (".db").
 * - Always protects the newest backup snapshot.
 * - Keeps the newest snapshot in each of the last `keepHourly` distinct UTC hour buckets (default 24).
 * - Keeps the newest snapshot in each of the last `keepDaily` distinct UTC day buckets (default 30).
 * Returns only the expired keys safe to delete, sorted oldest-first.
 */
export const selectExpiredSqliteBackups = (
  entries: ReadonlyArray<BackupObjectEntry>,
  policy: BackupRetentionPolicy = {},
): ReadonlyArray<string> => {
  const prefix = policy.prefix ?? "backups/sqlite/";
  const suffix = policy.suffix ?? ".db";
  const keepHourly = policy.keepHourly ?? 24;
  const keepDaily = policy.keepDaily ?? 30;

  const matching = entries
    .filter((e) => e.key.startsWith(prefix) && e.key.endsWith(suffix))
    .sort((a, b) => b.lastModifiedIso.localeCompare(a.lastModifiedIso) || b.key.localeCompare(a.key));

  if (matching.length === 0) return [];

  const keepKeys = new Set<string>();
  const newest = matching[0];
  if (newest) keepKeys.add(newest.key);

  const keptHours = new Set<string>();
  for (const item of matching) {
    const hourBucket = item.lastModifiedIso.slice(0, 13);
    if (!keptHours.has(hourBucket) && keptHours.size < keepHourly) {
      keptHours.add(hourBucket);
      keepKeys.add(item.key);
    }
  }

  const keptDays = new Set<string>();
  for (const item of matching) {
    const dayBucket = item.lastModifiedIso.slice(0, 10);
    if (!keptDays.has(dayBucket) && keptDays.size < keepDaily) {
      keptDays.add(dayBucket);
      keepKeys.add(item.key);
    }
  }

  return matching
    .filter((e) => !keepKeys.has(e.key))
    .reverse()
    .map((e) => e.key);
};
