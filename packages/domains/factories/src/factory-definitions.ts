/** What each factory is, as its vertical declares it. */
import { eq, ne } from "drizzle-orm";
import type { Effect } from "effect";
import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import { factories } from "./schema";

export type FactoryRow = typeof factories.$inferSelect;

/**
 * Store a factory as its vertical declares it. Joins the caller's transaction. Every column has to be
 * given, or one left out would keep its old value. Only the payload schema is not the vertical's to change.
 */
export const upsertFactory = (db: ControlPlaneSqlite, factory: Omit<FactoryRow, "payload_schema_json">): void => {
  db.insert(factories).values(factory).onConflictDoUpdate({ target: factories.id, set: factory }).run();
};

export const makeFactoryDefinitions = (db: ControlPlaneSqlite) => ({
  /** Every factory that people work with: not the one of proposals, which is Factorify's own. */
  list: (): Effect.Effect<ReadonlyArray<FactoryRow>, ControlPlaneError> =>
    attempt("all", () => db.select().from(factories).where(ne(factories.id, PROPOSAL_FACTORY_ID)).orderBy(factories.id).all()),

  find: (id: string): Effect.Effect<FactoryRow | undefined, ControlPlaneError> =>
    attempt("get", () => db.select().from(factories).where(eq(factories.id, id)).get()),
});

export type FactoryDefinitions = ReturnType<typeof makeFactoryDefinitions>;
