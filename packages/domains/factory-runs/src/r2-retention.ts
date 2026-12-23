interface BackupObjectEntry {
  readonly key: string;
  readonly lastModifiedIso: string;
}

/**
 * The control plane's database backups in R2 that may be deleted, oldest first: all but the `keepLatest`
 * newest. Nothing but a database backup is ever listed.
 */
export const selectExpiredSqliteBackups = (entries: ReadonlyArray<BackupObjectEntry>, keepLatest: number): ReadonlyArray<string> =>
  entries
    .filter((entry) => entry.key.startsWith("backups/sqlite/") && entry.key.endsWith(".db"))
    .sort((a, b) => b.lastModifiedIso.localeCompare(a.lastModifiedIso) || b.key.localeCompare(a.key))
    .slice(keepLatest)
    .map(({ key }) => key)
    .reverse();
