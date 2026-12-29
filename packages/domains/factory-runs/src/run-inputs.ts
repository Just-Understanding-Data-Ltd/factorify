/**
 * Whether a factory has already run an input. A push or a proposal asks for up to 500 inputs inside one write
 * transaction, so each finder prepares its statement once and answers from an index. And whether it is an input.
 */
import { and, asc, desc, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { Option } from "effect";
import { type ControlPlaneSqlite, decodeJson, isJsonObject } from "@factorify/runtime";
import { UNSUCCESSFUL_RUN_STATUSES } from "./run-status";
import { inWorkspace } from "./run-workspace";
import { factoryRuns } from "./schema";

/** Why a run cannot take this text as its input, or undefined when it can (INV-DUR-056). */
export const inputRefusal = (payloadJson: string): string | undefined =>
  Option.exists(decodeJson(payloadJson), isJsonObject) ? undefined : 'payloadJson must be a JSON object that can be read, such as {"topic":"tea"}';

/** What a run id already stands for, or undefined when it is free (INV-DISPATCH-022). */
export const findRunInput = (db: ControlPlaneSqlite, runId: string) =>
  db
    .select({ factory_id: factoryRuns.factory_id, input_sha256: factoryRuns.input_sha256, arm_id: factoryRuns.arm_id, workspace_id: factoryRuns.workspace_id })
    .from(factoryRuns)
    .where(eq(factoryRuns.id, runId))
    .get();

/** The run whose id is this one but for its case. */
export const findTwin = (db: ControlPlaneSqlite, runId: string): string | undefined =>
  db
    .select({ id: factoryRuns.id })
    .from(factoryRuns)
    .where(and(sql`${factoryRuns.id} COLLATE NOCASE = ${runId}`, ne(factoryRuns.id, runId)))
    .limit(1)
    .get()?.id;

export const twinRefusal = (runId: string, twin: string): string =>
  `Run id "${runId}" differs from "${twin}" only in case, and a disk may keep the files of both in one folder. Give it another id`;

/**
 * Finds the first run of a factory that holds an input, of any arm when `armId` is null. A run that a topic proposal
 * created is keyed by its topic hash, which ignores case and spacing. A run that ended without a result does not hold
 * its input. Only the runs of one workspace are looked at, or with null those of none: the same input for another
 * workspace is other work (INV-DISPATCH-119).
 */
export const inputFinder = (
  db: ControlPlaneSqlite,
  { factoryId, armId, workspaceId = null }: { readonly factoryId: string; readonly armId: string | null; readonly workspaceId?: string | null | undefined },
) => {
  const inputSha256 = sql.placeholder("inputSha256");
  const found = db
    .select({ id: factoryRuns.id })
    .from(factoryRuns)
    .where(
      and(
        eq(factoryRuns.factory_id, factoryId),
        // Says again what the next condition implies, so that SQLite looks both hashes up in the index.
        inArray(factoryRuns.input_sha256, [inputSha256, sql.placeholder("topicHash")]),
        or(eq(factoryRuns.input_sha256, inputSha256), sql`json_extract(${factoryRuns.manifest_json}, '$.topicHash') = ${factoryRuns.input_sha256}`),
        armId === null ? undefined : eq(factoryRuns.arm_id, armId),
        inWorkspace(workspaceId),
        notInArray(factoryRuns.status, [...UNSUCCESSFUL_RUN_STATUSES]),
      ),
    )
    .orderBy(asc(sql`rowid`))
    .limit(1)
    .prepare();
  return (input: { readonly inputSha256: string; readonly topicHash: string }): string | undefined => found.get(input)?.id;
};

/** A topic's title as titles are compared: case and the space around it say nothing. */
export const topicTitle = (title: string): string => title.trim().toLowerCase();

/**
 * Finds the run of a factory that a topic repeats: one of the same topic hash, else the first with the same title. It
 * knows the titles as they were when it was made. SQLite's LOWER changes only the letters of ASCII, so the titles are
 * compared here. Only the runs of one workspace are looked at, or with null those of none.
 */
export const topicFinder = (db: ControlPlaneSqlite, factoryId: string, workspaceId: string | null = null) => {
  const ofFactory = and(eq(factoryRuns.factory_id, factoryId), inWorkspace(workspaceId));
  const byHash = db
    .select({ id: factoryRuns.id })
    .from(factoryRuns)
    .where(and(ofFactory, eq(factoryRuns.input_sha256, sql.placeholder("topicHash"))))
    .limit(1)
    .prepare();
  // Newest first, so that the first run with a title is the one that stays in the map.
  const byTitle = new Map(
    db
      .select({ id: factoryRuns.id, title: factoryRuns.title })
      .from(factoryRuns)
      .where(ofFactory)
      .orderBy(desc(factoryRuns.created_at), desc(factoryRuns.id))
      .all()
      .map(({ id, title }) => [topicTitle(title), id]),
  );
  return (topic: { readonly topicHash: string; readonly title: string }): string | undefined =>
    byHash.get({ topicHash: topic.topicHash })?.id ?? byTitle.get(topicTitle(topic.title));
};
