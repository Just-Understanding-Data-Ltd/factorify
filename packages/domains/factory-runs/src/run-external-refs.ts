/**
 * What runs made in other systems, such as an article or a message. Each is found by its id there, for instance to
 * record how it did, and belongs to one run. They outlive the journal of a run that has ended. Every function joins
 * the caller's transaction.
 */
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { type ControlPlaneError, type ControlPlaneSqlite, newId, refuse } from "@factorify/runtime";
import type { ExternalRefKey, PublishedRef } from "@factorify/sdk/protocol";
import { runExternalRefs } from "./schema";

export type ExternalRef = typeof runExternalRefs.$inferSelect;

/** How a step failed that made something another run has already. */
export const EXTERNAL_REF_CONFLICT = "external_ref_conflict";

export const nameOfRef = ({ system, kind, externalId }: ExternalRefKey): string => `${system}/${kind}/${externalId}`;

export const findExternalRef = (db: ControlPlaneSqlite, { system, kind, externalId }: ExternalRefKey): ExternalRef | undefined =>
  db
    .select()
    .from(runExternalRefs)
    .where(and(eq(runExternalRefs.system, system), eq(runExternalRefs.kind, kind), eq(runExternalRefs.external_id, externalId)))
    .get();

/** Who made it, and when that is recorded. */
interface RefMaker {
  readonly runId: string;
  readonly factoryId: string;
  /** Absent when a person did it by hand. */
  readonly stepName?: string | undefined;
  readonly at: string;
}

interface RecordedRef {
  readonly ref: ExternalRef;
  /** False when it stood already. */
  readonly created: boolean;
}

/** Why the run cannot have all of these, if so: one is another run's, which the refusal names. */
const refuseTaken = (db: ControlPlaneSqlite, refs: ReadonlyArray<ExternalRefKey>, { runId }: RefMaker): ControlPlaneError | undefined => {
  for (const ref of refs) {
    const found = findExternalRef(db, ref);
    if (found && found.run_id !== runId) return refuse("conflict", `External ref ${nameOfRef(ref)} already belongs to run "${found.run_id}"`);
  }
  return undefined;
};

const keepRef = (db: ControlPlaneSqlite, { system, kind, externalId, url, publishedAt }: PublishedRef, { runId, factoryId, stepName, at }: RefMaker): RecordedRef => {
  const before = findExternalRef(db, { system, kind, externalId });
  if (before?.superseded_at === null) {
    if (before.step_name !== null || !stepName) return { ref: before, created: false };
    // A person was first to say so, and now the step that made it does.
    db.update(runExternalRefs).set({ step_name: stepName }).where(eq(runExternalRefs.id, before.id)).run();
    return { ref: { ...before, step_name: stepName }, created: false };
  }
  const said = { step_name: stepName || null, url: url || null, published_at: publishedAt, superseded_at: null };
  if (before) {
    db.update(runExternalRefs).set(said).where(eq(runExternalRefs.id, before.id)).run();
    return { ref: { ...before, ...said }, created: true };
  }
  const ref: ExternalRef = { id: newId("ref"), run_id: runId, factory_id: factoryId, system, kind, external_id: externalId, ...said, created_at: at };
  db.insert(runExternalRefs).values(ref).run();
  return { ref, created: true };
};

/**
 * Keep that a run made this. Saying it again only adds the step that made it, if that was not known. But when a
 * rewind had set it aside, the work that replaced the old has made the same thing again, so it stands with what is
 * said of it now.
 */
export const recordExternalRef = (db: ControlPlaneSqlite, ref: PublishedRef, by: RefMaker): RecordedRef | ControlPlaneError =>
  refuseTaken(db, [ref], by) ?? keepRef(db, ref, by);

/** The same for all that one step made, or for none of it when another run has some. Answers with those that are new. */
export const recordExternalRefs = (db: ControlPlaneSqlite, refs: ReadonlyArray<PublishedRef>, by: RefMaker): ReadonlyArray<ExternalRef> | ControlPlaneError =>
  refuseTaken(db, refs, by) ?? refs.map((ref) => keepRef(db, ref, by)).flatMap(({ ref, created }) => (created ? [ref] : []));

interface ExternalRefFilter {
  readonly runId?: string | undefined;
  readonly factoryId?: string | undefined;
  readonly system?: string | undefined;
  /** From this moment on. */
  readonly publishedAfter?: string | undefined;
  /** Up to and including this moment. */
  readonly publishedBefore?: string | undefined;
  readonly after?: { readonly publishedAt: string; readonly id: string } | undefined;
  readonly limit: number;
}

/** What was published last comes first, from the one after `after`: one more than `limit`, which says whether there is another page. */
export const listExternalRefs = (
  db: ControlPlaneSqlite,
  { runId, factoryId, system, publishedAfter, publishedBefore, after, limit }: ExternalRefFilter,
): ReadonlyArray<ExternalRef> => {
  const { id, published_at } = runExternalRefs;
  return db
    .select()
    .from(runExternalRefs)
    .where(
      and(
        // An empty value asks for nothing.
        runId ? eq(runExternalRefs.run_id, runId) : undefined,
        factoryId ? eq(runExternalRefs.factory_id, factoryId) : undefined,
        system ? eq(runExternalRefs.system, system) : undefined,
        publishedAfter ? gte(published_at, publishedAfter) : undefined,
        publishedBefore ? lte(published_at, publishedBefore) : undefined,
        after && sql`(${published_at}, ${id}) < (${after.publishedAt}, ${after.id})`,
      ),
    )
    .orderBy(desc(published_at), desc(id))
    .limit(limit + 1)
    .all();
};

/**
 * A rewind sets aside what the steps it forgets had made elsewhere, and once finished work is replaced also what was
 * recorded by hand without a step. They stay on record, but nothing measured of them counts for the new work.
 * True when all that the run had made still stands: then what was measured of it goes on counting.
 */
export const supersedeExternalRefs = (
  db: ControlPlaneSqlite,
  { runId, stepNames, replacedWork, at }: { readonly runId: string; readonly stepNames: ReadonlyArray<string>; readonly replacedWork: boolean; readonly at: string },
): boolean => {
  const { id, run_id, step_name, superseded_at } = runExternalRefs;
  const stands = and(eq(run_id, runId), isNull(superseded_at));
  const { changes } = db
    .update(runExternalRefs)
    .set({ superseded_at: at })
    .where(and(stands, or(inArray(step_name, [...stepNames]), replacedWork ? isNull(step_name) : undefined)))
    .run();
  return Number(changes) === 0 && db.select({ id }).from(runExternalRefs).where(stands).limit(1).get() !== undefined;
};
