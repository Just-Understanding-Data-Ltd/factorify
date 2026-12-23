interface BackupObjectEntry {
  readonly key: string;
  readonly lastModifiedIso: string;
}

const KEEP_HOURLY = 24;
const KEEP_DAILY = 30;

/**
 * The control plane's database backups in R2 that may be deleted, oldest first. It keeps the newest of
 * each of the last 24 hours, and of each of the last 30 days, that have one. Nothing but a database
 * backup is ever listed.
 */
export const selectExpiredSqliteBackups = (entries: ReadonlyArray<BackupObjectEntry>): ReadonlyArray<string> => {
  const newestFirst = entries
    .filter((entry) => entry.key.startsWith("backups/sqlite/") && entry.key.endsWith(".db"))
    .sort((a, b) => b.lastModifiedIso.localeCompare(a.lastModifiedIso) || b.key.localeCompare(a.key));

  /** The newest backup of each of the last `periods` that have one; a period is a prefix of its time. */
  const newestOfEach = (prefixLength: number, periods: number): ReadonlyArray<string> => {
    const kept = new Map<string, string>();
    for (const { key, lastModifiedIso } of newestFirst) {
      const period = lastModifiedIso.slice(0, prefixLength);
      if (!kept.has(period) && kept.size < periods) kept.set(period, key);
    }
    return [...kept.values()];
  };

  const keep = new Set([...newestOfEach("2026-12-21T09".length, KEEP_HOURLY), ...newestOfEach("2026-12-21".length, KEEP_DAILY)]);
  return newestFirst
    .map(({ key }) => key)
    .filter((key) => !keep.has(key))
    .reverse();
};
