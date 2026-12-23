/** The table of `supervisors`, for the database to be made with. */
export const SUPERVISORS_DDL = `
CREATE TABLE IF NOT EXISTS supervisors (
  factory_id TEXT PRIMARY KEY,
  is_on INTEGER NOT NULL DEFAULT 1,
  next_look_at TEXT NOT NULL,
  told_until TEXT,
  last_run_id TEXT,
  not_started TEXT,
  updated_at TEXT NOT NULL
);
`;
