/**
 * Brings the work of another control plane into this one, for a person who runs two and wants to go on with one:
 * its runs with all that hangs on them and their files, what it spent and what was done in it, and its factories,
 * schedules and the like where there are none of that name here. tables.ts says what becomes of each table.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getTableName } from "drizzle-orm";
import { Effect } from "effect";
import { type ControlPlaneError, inTransaction, newId, refuse } from "@factorify/runtime";
import { enqueueEveryOutboundDelivery, makeAuditLog, skipOutboundWebhookEvents } from "@domains/audit";
import { storedRowWriter } from "@domains/factory-runs";
import { makeEventBus } from "../../platform/adapters";
import { makeBackupRunner } from "../backup";
import { controlPlaneSchema } from "../../platform/db/schema";
import { openSqliteDb, type SqliteDb } from "../../platform/db/sqlite";
import { makeInstrumentation } from "../../platform/instrumentation";
import { counted, listed } from "../../platform/words";
import { copyFiles, type FilePlan, planFiles } from "./files";
import { type AddedEvidence, carryRows, type SortedRuns, sortRuns, type TableTally } from "./rows";
import { openCopyOf, refuseOlder } from "./source";

export interface ImportInput {
  /** The database file of the other control plane, which nothing uses any more. */
  readonly from: string;
  /** Its artifacts folder, or a copy of it. */
  readonly files?: string | undefined;
  /** The database file of the control plane that stays, which is stopped. */
  readonly dbPath: string;
  readonly artifactsRoot: string;
  /** The bucket that this control plane keeps files in, if it does. */
  readonly r2Bucket?: string | undefined;
  /** Whether it is done, or only said what it would do. */
  readonly apply: boolean;
  /** Told of each step of what takes a while. */
  readonly tell?: (line: string) => void;
}

export interface ImportReport {
  /** Why it cannot be done. Then nothing was. */
  readonly problems: ReadonlyArray<string>;
  readonly tables: ReadonlyArray<TableTally>;
  /** What is added to arms that both have. */
  readonly evidence: ReadonlyArray<AddedEvidence>;
  /** Runs of the other that are here already, and stay as they are here. */
  readonly runsHere: number;
  readonly files: FilePlan;
  /** Whether anything was changed. */
  readonly done: boolean;
}

const NAMED = 5;

const problemsOf = ({ clashes, held }: SortedRuns, tables: ReadonlyArray<TableTally>, files: FilePlan): ReadonlyArray<string> => [
  ...(clashes.length > 0 ? [`Another run has the same id here: ${listed(clashes, NAMED)}.`] : []),
  ...(held.length > 0
    ? [`A worker of the other control plane may still hold ${listed(held.map(({ runId }) => runId), NAMED)}. Stop it, and try again after ${held.map(({ until }) => until).sort().at(-1)}.`]
    : []),
  ...tables.flatMap(({ decision, clashes: keys }) =>
    keys.length > 0 ? [`${counted(keys.length, "row")} of ${getTableName(decision.table)} have the id of another row here: ${listed(keys, NAMED)}.`] : [],
  ),
  ...(files.clashes.length > 0 ? [`Another file has the same name here: ${listed(files.clashes, NAMED)}.`] : []),
  ...(files.bytesShort > 0 ? [`The disk needs ${Math.ceil(files.bytesShort / 1024 ** 2)} MB more for the files.`] : []),
];

/** Says what an import would take and what is in its way and, with `apply` and nothing in its way, does it: all of it or nothing. */
export const importControlPlane = (input: ImportInput): Effect.Effect<ImportReport, ControlPlaneError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { from, files: folder, dbPath, artifactsRoot, r2Bucket, tell = () => undefined } = input;
      if (!existsSync(from)) return yield* refuse("not_found", `There is no file ${from}.`);
      if (!existsSync(dbPath)) return yield* refuse("not_found", `This control plane has no database yet at ${dbPath}. Start it once, and stop it.`);
      if (realpathSync(from) === realpathSync(dbPath)) return yield* refuse("bad_request", `${from} is the database of this control plane itself.`);
      if (folder !== undefined && !existsSync(folder)) return yield* refuse("not_found", `There is no folder ${folder}.`);
      const to = yield* Effect.acquireRelease(openSqliteDb(dbPath), (db) => db.close());
      yield* to.takeAlone().pipe(Effect.mapError(({ code, message }) => refuse(code, code === "conflict" ? `${message}. Stop this control plane first.` : message)));
      yield* refuseOlder(to);
      const other = yield* openCopyOf(from);

      const databases = { from: other.orm, to: to.orm };
      const runs = sortRuns(databases, new Date().toISOString());
      const { tables, evidence } = carryRows(databases, runs);
      const files = yield* planFiles(databases, runs, { folder, artifactsRoot, r2Bucket });
      const problems = problemsOf(runs, tables, files);
      const plan = { problems, tables, evidence, runsHere: [...runs.runs.values()].filter(({ taken }) => !taken).length, files };
      const nothing = files.copy.length === 0 && evidence.length === 0 && tables.every(({ taken }) => taken === 0);
      if (!input.apply || problems.length > 0 || nothing) return { ...plan, done: false };

      tell(`Kept a copy of this control plane's database: ${yield* backUp(to)}`);
      if (folder !== undefined && files.copy.length + files.here.length > 0) {
        tell(`Copying ${counted(files.copy.length, "file")} ...`);
        yield* copyFiles(folder, artifactsRoot, files);
      }
      tell("Writing to the database ...");
      yield* inTransaction(to.orm, () => {
        const now = new Date();
        const at = now.toISOString();
        // What runs did there is no news here: our own events are read first, and the ones that arrive are passed over.
        enqueueEveryOutboundDelivery(to.orm, now);
        const written = carryRows(databases, runs, at);
        skipOutboundWebhookEvents(to.orm);
        storedRowWriter(to.orm, controlPlaneSchema.auditLog)({
          id: newId("aud"),
          actor: "operator",
          action: "import.completed",
          resource_type: "database",
          resource_id: basename(from),
          detail_json: JSON.stringify({ files: files.copy.length, ...Object.fromEntries(written.tables.filter(({ taken }) => taken > 0).map(({ decision, taken }) => [getTableName(decision.table), taken])) }),
          created_at: at,
        });
      });
      return { ...plan, done: true };
    }),
  );

/** On this disk, also for a control plane that keeps its backups in R2, as that is where it is wanted if this goes wrong. */
const backUp = (db: SqliteDb): Effect.Effect<string, ControlPlaneError> =>
  makeBackupRunner({ db, localBackupsDir: join(dirname(db.path), "backups"), auditLog: makeAuditLog(db.orm), instrumentation: makeInstrumentation(db, makeEventBus()) })("operator").pipe(
    Effect.map(({ localPath }) => String(localPath)),
  );
