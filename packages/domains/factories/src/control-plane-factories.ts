/**
 * Control-plane factory rows other control-plane services read (webhooks check the factory
 * exists). Takes the caller's Drizzle handle to join its transaction.
 *
 * The factories table has no Drizzle definition yet, so the row is read with parameterised Drizzle
 * `sql` and decoded with a schema.
 */
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";

const FactoryRows = Schema.Array(Schema.Struct({ id: Schema.String, stages_json: Schema.String }));

export interface ControlPlaneFactory {
  readonly id: string;
  readonly stages_json: string;
}

export const findControlPlaneFactory = (db: ControlPlaneSqlite, factoryId: string): ControlPlaneFactory | undefined => {
  const [row] = Schema.decodeUnknownSync(FactoryRows)(
    db.all(sql`SELECT id, stages_json FROM factories WHERE id = ${factoryId} LIMIT 1`),
  );
  return row;
};
