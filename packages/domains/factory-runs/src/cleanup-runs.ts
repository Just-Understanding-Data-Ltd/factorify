/**
 * The runs of the clean-ups of machines. A clean-up is a run of one of the clean-up factories whose payload names its
 * machine, so there is no table of them: what it ended with is written down once as an event, which outlasts the
 * history of its run. Every function joins the caller's transaction.
 */
import { and, desc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { CleanupTrigger, DISK_CLEANUP_FACTORY_ID, WORKTREE_CLEANUP_FACTORY_ID } from "@factorify/cleanup/plan";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { type CleanupEnded, CleanupEndedSchema } from "./cleanup-ended";
import { eventTypeInRun } from "./factory-event-log";
import { OPEN_RUN_STATUSES, TERMINAL_RUN_STATUSES } from "./run-status";
import { factoryEvents, factoryRuns } from "./schema";

export const CLEANUP_FACTORIES = [DISK_CLEANUP_FACTORY_ID, WORKTREE_CLEANUP_FACTORY_ID] as const;
export type CleanupFactory = (typeof CLEANUP_FACTORIES)[number];

/** The event that says what a clean-up of each kind came to. */
export const CLEANUP_ENDED = { [DISK_CLEANUP_FACTORY_ID]: "disk_cleanup_ended", [WORKTREE_CLEANUP_FACTORY_ID]: "worktree_cleanup_ended" } as const;

const isCleanupFactory = Schema.is(Schema.Literals(CLEANUP_FACTORIES));

/** What a clean-up was started with, as much of it as says whose it is. */
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ payload: Schema.Struct({ host: Schema.String, trigger: CleanupTrigger, apply: Schema.Boolean, pass: Schema.optionalKey(Schema.Int) }) })),
);

/** A clean-up of a machine, as its run tells it. */
export interface CleanupRun {
  readonly id: string;
  readonly factoryId: CleanupFactory;
  readonly host: string;
  readonly trigger: CleanupTrigger;
  readonly apply: boolean;
  readonly pass: number;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastError: string | null;
}

const COLUMNS = {
  id: factoryRuns.id,
  factoryId: factoryRuns.factory_id,
  status: factoryRuns.status,
  manifestJson: factoryRuns.manifest_json,
  createdAt: factoryRuns.created_at,
  updatedAt: factoryRuns.updated_at,
  lastError: factoryRuns.last_error,
};

/** The run as a clean-up, or nothing when it was started with something else. */
const asCleanup = ({ manifestJson, factoryId, ...row }: Omit<CleanupRun, "factoryId" | "host" | "trigger" | "apply" | "pass"> & { readonly manifestJson: string; readonly factoryId: string }): ReadonlyArray<CleanupRun> => {
  const manifest = Option.getOrUndefined(decodeManifest(manifestJson));
  if (manifest === undefined || !isCleanupFactory(factoryId)) return [];
  const { host, trigger, apply, pass = 1 } = manifest.payload;
  return [{ ...row, factoryId, host, trigger, apply, pass }];
};

const ofHost = (host: string) => sql`json_extract(${factoryRuns.manifest_json}, '$.payload.host') = ${host}`;

/** The last clean-ups of this kind of one machine, the newest first. */
export const lastCleanups = (db: ControlPlaneSqlite, { factoryId, host, limit }: { readonly factoryId: CleanupFactory; readonly host: string; readonly limit: number }): ReadonlyArray<CleanupRun> =>
  db
    .select(COLUMNS)
    .from(factoryRuns)
    .where(and(eq(factoryRuns.factory_id, factoryId), ofHost(host)))
    .orderBy(desc(factoryRuns.created_at), desc(factoryRuns.id))
    .limit(limit)
    .all()
    .flatMap(asCleanup);

/** The clean-up that a run is, or nothing when it is no clean-up. */
export const findCleanup = (db: ControlPlaneSqlite, runId: string): CleanupRun | undefined =>
  db.select(COLUMNS).from(factoryRuns).where(eq(factoryRuns.id, runId)).limit(1).all().flatMap(asCleanup)[0];

/** The clean-up of a machine that is under way, of either kind: one at a time works on a machine. */
export const openCleanup = (db: ControlPlaneSqlite, host: string): CleanupRun | undefined =>
  db
    .select(COLUMNS)
    .from(factoryRuns)
    .where(and(inArray(factoryRuns.factory_id, [...CLEANUP_FACTORIES]), inArray(factoryRuns.status, [...OPEN_RUN_STATUSES]), ofHost(host)))
    .orderBy(desc(factoryRuns.created_at))
    .limit(1)
    .all()
    .flatMap(asCleanup)[0];

/** Clean-ups that have ended and whose end is not written down yet, the oldest first. */
export const cleanupsToSettle = (db: ControlPlaneSqlite, limit: number): ReadonlyArray<CleanupRun> =>
  db
    .select(COLUMNS)
    .from(factoryRuns)
    .where(
      and(
        inArray(factoryRuns.factory_id, [...CLEANUP_FACTORIES]),
        inArray(factoryRuns.status, [...TERMINAL_RUN_STATUSES]),
        isNull(factoryRuns.history_pruned_at),
        notExists(
          db
            .select({ id: factoryEvents.event_id })
            .from(factoryEvents)
            .where(and(eq(factoryEvents.run_id, factoryRuns.id), inArray(eventTypeInRun, Object.values(CLEANUP_ENDED)))),
        ),
      ),
    )
    .orderBy(factoryRuns.created_at, factoryRuns.id)
    .limit(limit)
    .all()
    .flatMap(asCleanup);

const decodeEnded = Schema.decodeUnknownOption(Schema.fromJsonString(CleanupEndedSchema));

/** What the last clean-up of this kind of a machine came to, with when it was written down. */
export const lastCleanupEnded = (db: ControlPlaneSqlite, { factoryId, host }: { readonly factoryId: CleanupFactory; readonly host: string }): (CleanupEnded & { readonly runId: string; readonly at: string }) | undefined => {
  const row = db
    .select({ runId: factoryEvents.run_id, at: factoryEvents.occurred_at, payloadJson: factoryEvents.payload_json })
    .from(factoryEvents)
    .where(and(eq(factoryEvents.event_type, CLEANUP_ENDED[factoryId]), sql`json_extract(${factoryEvents.payload_json}, '$.host') = ${host}`))
    .orderBy(desc(factoryEvents.occurred_at))
    .limit(1)
    .get();
  const ended = row && Option.getOrUndefined(decodeEnded(row.payloadJson));
  return row && ended ? { ...ended, runId: row.runId ?? "", at: row.at } : undefined;
};

/** Whether the end of this clean-up is written down already: another control plane on the database may have done it. */
export const isCleanupSettled = (db: ControlPlaneSqlite, runId: string): boolean =>
  db
    .select({ id: factoryEvents.event_id })
    .from(factoryEvents)
    .where(and(eq(factoryEvents.run_id, runId), inArray(eventTypeInRun, Object.values(CLEANUP_ENDED))))
    .limit(1)
    .all().length > 0;

/**
 * The rules that clean-ups of this kind of a machine that passed looked with, each as its fingerprint: a rule that none
 * of them looked with is new to it. One whose plan or rule was refused did not look with it.
 */
export const fingerprintsSeen = (db: ControlPlaneSqlite, { factoryId, host }: { readonly factoryId: CleanupFactory; readonly host: string }): ReadonlySet<string> =>
  new Set(
    db
      .selectDistinct({ looked: sql`json_extract(${factoryEvents.payload_json}, '$.looked')`.mapWith(String) })
      .from(factoryEvents)
      .where(
        and(
          eq(factoryEvents.event_type, CLEANUP_ENDED[factoryId]),
          sql`json_extract(${factoryEvents.payload_json}, '$.host') = ${host}`,
          sql`json_extract(${factoryEvents.payload_json}, '$.status') = 'passed'`,
          sql`json_extract(${factoryEvents.payload_json}, '$.looked') <> ''`,
        ),
      )
      .all()
      .flatMap(({ looked }) => looked.split(" ")),
  );

/**
 * Of these names of folders, those that no run of this control plane has, also when case is ignored: on a disk that
 * ignores case a run whose id differs only in case has the same folder.
 */
export const unknownRunIds = (db: ControlPlaneSqlite, runIds: ReadonlyArray<string>): ReadonlyArray<string> => {
  const known = new Set(
    Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String })))(
      db.all(sql`SELECT asked.value AS id FROM json_each(${JSON.stringify(runIds)}) AS asked
        WHERE EXISTS (SELECT 1 FROM factory_runs WHERE factory_runs.id = asked.value COLLATE NOCASE)`),
    ).map(({ id }) => id),
  );
  return runIds.filter((runId) => !known.has(runId));
};
