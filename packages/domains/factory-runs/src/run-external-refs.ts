/**
 * External refs on the control-plane SQLite database: links a run to something it created in another
 * system. Unique on (system, kind, external_id). Outlives journal pruning. Every function joins the
 * caller's transaction.
 */
import { and, desc, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";
import { newId, type ControlPlaneSqlite } from "@factorify/runtime";
import { runExternalRefs } from "./schema";

export type ExternalRef = typeof runExternalRefs.$inferSelect;

export interface ExternalRefKey {
  readonly system: string;
  readonly kind: string;
  readonly externalId: string;
}

export interface RecordExternalRefInput extends ExternalRefKey {
  readonly runId: string;
  readonly factoryId: string;
  readonly stepName?: string | undefined;
  readonly url?: string | undefined;
  readonly publishedAt: string;
  readonly at: string;
}

export type RecordExternalRefResult =
  | { readonly ok: true; readonly ref: ExternalRef; readonly created: boolean }
  | { readonly ok: false; readonly code: "bad_request" | "conflict"; readonly message: string; readonly existingRunId?: string };

export const findExternalRef = (db: ControlPlaneSqlite, key: ExternalRefKey): ExternalRef | undefined =>
  db
    .select()
    .from(runExternalRefs)
    .where(
      and(
        eq(runExternalRefs.system, key.system.trim()),
        eq(runExternalRefs.kind, key.kind.trim()),
        eq(runExternalRefs.external_id, key.externalId.trim()),
      ),
    )
    .get();

/**
 * Check a batch of refs before writing a step outcome, so a conflict with another run refuses cleanly
 * without partially committing either the step outcome or earlier refs.
 */
export const checkExternalRefConflicts = (
  db: ControlPlaneSqlite,
  runId: string,
  refs: ReadonlyArray<ExternalRefKey & { readonly publishedAt: string }>,
): { readonly code: "bad_request" | "conflict"; readonly message: string } | undefined => {
  for (const ref of refs) {
    const system = ref.system.trim();
    const kind = ref.kind.trim();
    const externalId = ref.externalId.trim();
    const publishedAt = ref.publishedAt.trim();
    if (!system || !kind || !externalId || !publishedAt) {
      return { code: "bad_request", message: "External ref requires non-empty system, kind, externalId and publishedAt" };
    }
    if (!Number.isFinite(Date.parse(publishedAt))) {
      return { code: "bad_request", message: `External ref publishedAt "${publishedAt}" must be a valid ISO timestamp` };
    }
    const existing = findExternalRef(db, { system, kind, externalId });
    if (existing && existing.run_id !== runId) {
      return {
        code: "conflict",
        message: `External ref ${system}/${kind}/${externalId} already belongs to run "${existing.run_id}"`,
      };
    }
  }
  return undefined;
};

/**
 * Record an external ref for a run. Repeating the same ref for the same run changes nothing;
 * recording the same ref for another run returns a conflict naming the first run.
 */
export const recordExternalRef = (db: ControlPlaneSqlite, input: RecordExternalRefInput): RecordExternalRefResult => {
  const system = input.system.trim();
  const kind = input.kind.trim();
  const externalId = input.externalId.trim();
  const publishedAt = input.publishedAt.trim();
  if (!system || !kind || !externalId || !publishedAt) {
    return { ok: false, code: "bad_request", message: "External ref requires non-empty system, kind, externalId and publishedAt" };
  }
  if (!Number.isFinite(Date.parse(publishedAt))) {
    return { ok: false, code: "bad_request", message: `External ref publishedAt "${publishedAt}" must be a valid ISO timestamp` };
  }
  const existing = findExternalRef(db, { system, kind, externalId });
  if (existing) {
    if (existing.run_id !== input.runId) {
      return {
        ok: false,
        code: "conflict",
        existingRunId: existing.run_id,
        message: `External ref ${system}/${kind}/${externalId} already belongs to run "${existing.run_id}"`,
      };
    }
    return { ok: true, ref: existing, created: false };
  }
  const row: ExternalRef = {
    id: newId("ref"),
    run_id: input.runId,
    factory_id: input.factoryId,
    step_name: input.stepName?.trim() || null,
    system,
    kind,
    external_id: externalId,
    url: input.url?.trim() || null,
    published_at: publishedAt,
    superseded_at: null,
    created_at: input.at,
  };
  db.insert(runExternalRefs).values(row).run();
  return { ok: true, ref: row, created: true };
};

export interface ListExternalRefsFilter {
  readonly runId?: string | undefined;
  readonly factoryId?: string | undefined;
  readonly system?: string | undefined;
  readonly publishedBefore?: string | undefined;
  readonly publishedAfter?: string | undefined;
  readonly limit?: number | undefined;
}

export const listExternalRefs = (db: ControlPlaneSqlite, filter: ListExternalRefsFilter = {}): ReadonlyArray<ExternalRef> => {
  const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
  const clauses = [
    ...(filter.runId ? [eq(runExternalRefs.run_id, filter.runId)] : []),
    ...(filter.factoryId ? [eq(runExternalRefs.factory_id, filter.factoryId)] : []),
    ...(filter.system ? [eq(runExternalRefs.system, filter.system)] : []),
    ...(filter.publishedBefore ? [lte(runExternalRefs.published_at, filter.publishedBefore)] : []),
    ...(filter.publishedAfter ? [gte(runExternalRefs.published_at, filter.publishedAfter)] : []),
  ];
  const base = db.select().from(runExternalRefs);
  return (clauses.length > 0 ? base.where(and(...clauses)) : base)
    .orderBy(desc(runExternalRefs.published_at), desc(runExternalRefs.id))
    .limit(limit)
    .all();
};

/**
 * Mark active refs superseded when a rewind forgets their publishing step (or replaces completed work
 * for hand-recorded refs without a step name). Keeps the rows so they remain inspectable and unique.
 */
export const supersedeRefsForSteps = (
  db: ControlPlaneSqlite,
  params: {
    readonly runId: string;
    readonly stepNames: ReadonlyArray<string>;
    readonly replacedWork: boolean;
    readonly at: string;
  },
): number => {
  const stepMatch = params.stepNames.length > 0 ? inArray(runExternalRefs.step_name, params.stepNames) : undefined;
  const handMatch = params.replacedWork ? isNull(runExternalRefs.step_name) : undefined;
  const target = stepMatch && handMatch ? or(stepMatch, handMatch) : (stepMatch ?? handMatch);
  if (!target) return 0;
  const res = db
    .update(runExternalRefs)
    .set({ superseded_at: params.at })
    .where(and(eq(runExternalRefs.run_id, params.runId), isNull(runExternalRefs.superseded_at), target))
    .run();
  return Number(res.changes);
};
