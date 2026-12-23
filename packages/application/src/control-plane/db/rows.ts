/**
 * The rows of the tables these repositories read whole. SQLite checks no types when it answers, so a row
 * is decoded with its schema; rows.test.ts holds each one to the columns that are read, because decoding
 * drops a column the schema does not name.
 */
import { FactoryRunRowSchema } from "@domains/factory-runs/api";
import { Schema } from "effect";

export const RunRow = FactoryRunRowSchema;
export type RunRow = typeof RunRow.Type;

export { QueueSchema as QueueRow } from "@domains/queues/api";

