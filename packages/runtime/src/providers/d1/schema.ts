export {
  sqliteTable as table,
  integer,
  text,
  index,
  uniqueIndex,
  primaryKey,
  check,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const currentTimestamp = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;
