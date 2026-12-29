/**
 * Judging a run: what a person is shown of it, and what they say about it outside a review. Their answer to
 * a review that waits goes through its approval gate (approval-gates.ts), which moves the run on.
 */
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { Array as Arr, type Effect, Option, Schema } from "effect";
import { insertAnnotation } from "@domains/annotations";
import { attempt, ControlPlaneError, type ControlPlaneSqlite, inTransaction, refuse } from "@factorify/runtime";
import { answerIn, criteriaIn, isNote, type ReviewFile, type ReviewStep, type ReviewSubject, type RunEntry } from "@factorify/sdk/protocol";
import { rewindTargetOf } from "./approval-gates";
import { runAiPassed, RUN_PASS_THRESHOLD_SQL } from "./control-plane-runs";
import { artifactUrl } from "./published-file";
import { asEntryRow, entryWait, listRunEntries, LIVE_ENTRY, liveEntries, placesToGoBack } from "./run-entries";
import { withOwnAttachments } from "./run-artifacts";
import { MEDIA_PROBE_ENRICHER } from "./run-enrichments";
import { findRunRow } from "./run-list";
import type { RunRemark } from "./run-requests";
import { isTerminalRunStatus } from "./run-status";
import { runInput } from "./run-version-pin";
import { askedWorkspace } from "./run-workspace";
import { approvalGates, artifacts, factoryRuns, runEnrichments, workflowJournal } from "./schema";

/** What a run that is judged has to show. */
export type RunUnderReview = Omit<ReviewSubject, "annotations" | "settings" | "compareWith" | "stillMaking">;

/** The review that the run waits for: that of `entry`, or the one that has waited longest. */
export const waitingGate = (db: ControlPlaneSqlite, runId: string, entry?: string) =>
  db
    .select()
    .from(approvalGates)
    .where(and(eq(approvalGates.run_id, runId), eq(approvalGates.status, "pending"), entry === undefined ? undefined : eq(approvalGates.gate_id, entry)))
    .orderBy(asc(approvalGates.created_at), asc(sql`rowid`))
    .limit(1)
    .get();

/** Which reviews are asked for: those of one factory, of one workspace, of both or of all. */
interface AskedReviews {
  readonly factoryId?: string | undefined;
  /** Only those of the runs of this workspace: none of another, and none of a run that belongs to none. */
  readonly workspaceId?: string | undefined;
}

/** The reviews that wait for a person, the longest first, each with where it may send its run back to. */
const waitingReviews = (db: ControlPlaneSqlite, { factoryId, workspaceId }: AskedReviews) => {
  const reviews = db
    .select({
      approvalId: approvalGates.id,
      review: approvalGates.gate_id,
      runId: approvalGates.run_id,
      title: factoryRuns.title,
      factoryId: approvalGates.factory_id,
      score: factoryRuns.rubric_score,
      passMark: sql.raw(RUN_PASS_THRESHOLD_SQL).mapWith(Number),
      blockers: sql`COALESCE(${factoryRuns.blocker_count}, 0)`.mapWith(Number),
      since: approvalGates.created_at,
      workspaceId: factoryRuns.workspace_id,
    })
    .from(approvalGates)
    .innerJoin(factoryRuns, eq(factoryRuns.id, approvalGates.run_id))
    // A run that went on without its answer takes none any more.
    .where(
      and(
        eq(approvalGates.status, "pending"),
        eq(factoryRuns.status, "waiting-human-review"),
        factoryId === undefined ? undefined : eq(approvalGates.factory_id, factoryId),
        askedWorkspace(workspaceId),
      ),
    )
    .orderBy(asc(approvalGates.created_at), asc(sql`${approvalGates}.rowid`))
    .all();
  const { run_id, activity_name, kind, status, started_seq, finished_seq, wait_json } = workflowJournal;
  const waiting = db.select({ id: approvalGates.run_id }).from(approvalGates).where(eq(approvalGates.status, "pending"));
  // Without what each step gave, which can be megabytes.
  const entries = db.select({ run_id, activity_name, kind, status, started_seq, finished_seq, wait_json }).from(workflowJournal).where(and(inArray(run_id, waiting), LIVE_ENTRY)).orderBy(asc(started_seq)).all();
  const byRun = Arr.groupBy(entries.flatMap((row) => asEntryRow(row) ?? []), (entry) => entry.run_id);
  return reviews.map((review) => {
    const live = byRun[review.runId] ?? [];
    return { ...review, steps: placesToGoBack(live), goesBackTo: rewindTargetOf(live, review.review) ?? null };
  });
};

/** What the run has finished, in order, without what it waited for and what a step only noted. */
const reviewSteps = (entries: ReadonlyArray<RunEntry>): ReadonlyArray<ReviewStep> =>
  entries
    .flatMap(({ name, kind, outcome, score, blockers, finishedSeq }) => {
      if (outcome === null || finishedSeq === null || kind === "timer" || kind === "review" || isNote(name)) return [];
      const value = outcome.ok ? answerIn(outcome.value) : null;
      return [{ finishedSeq, step: { name, kind, value, error: outcome.ok ? null : outcome.error, score, blockers, criteria: kind === "eval" ? criteriaIn(value) : [] } }];
    })
    .sort((a, b) => a.finishedSeq - b.finishedSeq)
    .map(({ step }) => step);

/** The name a file was stored under, which is also the one it is served by. */
const storedName = (uri: string): string => uri.slice(uri.lastIndexOf("/") + 1);

/** What a worker says of each film, picture and sound it publishes. */
const decodeMeasured = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        filename: Schema.String,
        mimeType: Schema.String,
        sizeBytes: Schema.Number,
        /** Absent from an older worker. */
        step: Schema.optional(Schema.String),
        width: Schema.optional(Schema.Number),
        height: Schema.optional(Schema.Number),
        durationSeconds: Schema.optional(Schema.Number),
      }),
    ),
  ),
);

const textsIn = (value: Schema.Json): ReadonlyArray<string> =>
  typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(textsIn) : [];

/** The names of the files that entries returned, or have in their values. */
const filesNamedIn = (entries: ReadonlyArray<RunEntry>): ReadonlySet<string> =>
  new Set(entries.flatMap(({ artifact, outcome }) => [...(artifact ? [artifact.uri] : []), ...(outcome?.ok ? textsIn(outcome.value) : [])]).map(storedName));

/**
 * The run's files as it stands, oldest first: the media its steps published, and what they returned. A file
 * goes with its step's work, so what a step made before it was sent back, or had to start again, is left out.
 */
const reviewFiles = (db: ControlPlaneSqlite, runId: string, entries: ReadonlyArray<RunEntry>): ReadonlyArray<ReviewFile> => {
  const live = entries.filter(({ status }) => status !== "forgotten");
  const startedAt = new Map(live.map((entry) => [entry.name, entry.startedAt]));
  const returnedBy = new Map(live.flatMap(({ name, artifact }) => (artifact ? [[storedName(artifact.uri), name] as const] : [])));
  const named = filesNamedIn(live);
  const everNamed = filesNamedIn(entries);
  const stands = (filename: string) => named.has(filename) || !everNamed.has(filename);
  const file = (name: string, step = returnedBy.get(name)) => ({ name, url: artifactUrl(runId, name), step: step ?? null });

  const published = db
    .select()
    .from(runEnrichments)
    .where(and(eq(runEnrichments.run_id, runId), eq(runEnrichments.enricher_id, MEDIA_PROBE_ENRICHER)))
    .orderBy(asc(runEnrichments.updated_at), asc(sql`rowid`))
    .all()
    .flatMap(({ items_json, updated_at: at }) => Option.getOrElse(decodeMeasured(items_json), () => []).map((item) => ({ at, item })));
  const known = new Set(published.map(({ item }) => item.filename));
  const measured = published.flatMap(({ at, item: { filename, mimeType, sizeBytes, step, width, height, durationSeconds } }) => {
    const started = step === undefined ? undefined : startedAt.get(step);
    const current = step === undefined ? stands(filename) : named.has(filename) || (started !== undefined && started <= at);
    return current ? [{ at, file: { ...file(filename, step), mimeType, bytes: sizeBytes, width: width ?? null, height: height ?? null, seconds: durationSeconds ?? null } }] : [];
  });
  // One that was measured is left to the above, as its measurements say which step made it.
  const returned = db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.run_id, runId), ne(artifacts.retention_class, "attachment")))
    .orderBy(asc(artifacts.created_at), asc(sql`rowid`))
    .all()
    .filter(({ filename }) => !known.has(filename) && stands(filename))
    .map(({ filename, mime_type: mimeType, bytes, created_at: at }) => ({ at, file: { ...file(filename), mimeType, bytes, width: null, height: null, seconds: null } }));
  return [...measured, ...returned].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((found) => found.file);
};

/**
 * What to look at first: the files the review shows, else the run's final file, its newest film, its newest
 * sound, or all its pictures.
 */
const mainFiles = (files: ReadonlyArray<ReviewFile>, show: Schema.Json, finalUri: string | null): ReadonlyArray<ReviewFile> => {
  const shown = [...new Set(textsIn(show).map(storedName))].flatMap((name) => files.filter((file) => file.name === name));
  if (shown.length > 0) return shown;
  const of = (media: "video" | "audio" | "image") => files.filter(({ mimeType }) => mimeType.startsWith(`${media}/`));
  const [films, sounds, pictures] = [of("video"), of("audio"), of("image")];
  const final = finalUri === null ? [] : [...films, ...sounds, ...pictures].filter(({ name }) => name === storedName(finalUri));
  return [final, films.slice(-1), sounds.slice(-1), pictures].find((found) => found.length > 0) ?? [];
};

/**
 * Everything there is to see of a run, or undefined when there is no such run. Of its reviews that is the
 * one named `entry`, whether or not it still waits. Without a name it is the one that has waited longest,
 * else the last.
 */
export const findRunUnderReview = (db: ControlPlaneSqlite, runId: string, entry?: string): RunUnderReview | undefined => {
  const run = findRunRow(db, runId);
  if (!run) return undefined;
  const entries = listRunEntries(db, runId);
  const live = entries.filter(({ status }) => status !== "forgotten");
  const files = reviewFiles(db, runId, entries);
  const gate = waitingGate(db, runId, entry);
  const rows = liveEntries(db, runId);
  const reviews = rows.filter(({ kind }) => kind === "review");
  const name = entry ?? gate?.gate_id;
  const asked = name === undefined ? reviews.at(-1) : reviews.find(({ activity_name }) => activity_name === name);
  const wait = asked && entryWait(asked);
  const { show = null, page = null, surface = null } = wait?.kind === "review" ? wait : {};
  return {
    run: {
      id: runId,
      factoryId: run.factory_id,
      title: run.title,
      status: run.status,
      ended: isTerminalRunStatus(run.status),
      armId: run.arm_id,
      input: runInput(run.manifest_json),
      score: run.rubric_score,
      createdAt: run.created_at,
      ...(run.workspace_id === null ? {} : { workspaceId: run.workspace_id }),
    },
    page,
    show,
    surface,
    review: gate
      ? {
          approvalId: gate.id,
          name: gate.gate_id,
          steps: placesToGoBack(rows),
          sendsBackTo: rewindTargetOf(rows, gate.gate_id) ?? null,
        }
      : null,
    steps: reviewSteps(live),
    files,
    main: mainFiles(files, show, run.final_artifact_uri),
  };
};

/**
 * Keep what somebody says of a run outside a review, in the caller's transaction. A verdict also becomes the run's own,
 * but only once the run has ended: until then its review is what decides, so it is refused with `conflict`. An unknown
 * run is `not_found`, and one of another factory `bad_request`.
 */
export const annotateRun = (db: ControlPlaneSqlite, remark: RunRemark, at: string): { readonly id: string; readonly createdAt: string } | ControlPlaneError => {
  const { runId, factoryId, verdict } = remark;
  const run = findRunRow(db, runId);
  if (!run) return refuse("not_found", `Run ${runId} not found`);
  if (run.factory_id !== factoryId) return refuse("bad_request", `Run ${runId} belongs to factory ${run.factory_id}, not ${factoryId}`);
  const said = withOwnAttachments(db, runId, remark);
  if (said instanceof ControlPlaneError) return said;
  const gate = waitingGate(db, runId);
  if (verdict !== "note") {
    if (gate) return refuse("conflict", `Run ${runId} waits for review "${gate.gate_id}": answer it with approval ${gate.id}`);
    if (!isTerminalRunStatus(run.status)) return refuse("conflict", `Run ${runId} is ${run.status}, so it cannot be judged yet. Leave a note instead`);
    db.update(factoryRuns).set({ human_verdict: verdict, updated_at: at }).where(eq(factoryRuns.id, runId)).run();
  }
  return { id: insertAnnotation(db, { ...said, review: gate?.gate_id, aiPassed: runAiPassed(db, runId), createdAt: at }), createdAt: at };
};

/** The service behind judging runs, on the control-plane database. */
export const makeRunReviews = (db: ControlPlaneSqlite) => ({
  /** Everything a person needs to judge a run, by the review of that name when one is given, or undefined when there is no such run. */
  subject: (runId: string, entry?: string): Effect.Effect<RunUnderReview | undefined, ControlPlaneError> =>
    inTransaction(db, (tx) => findRunUnderReview(tx, runId, entry), "deferred"),

  /** Every review that waits: of one factory, of one workspace, of both or of all. */
  waiting: (asked: AskedReviews = {}) => attempt("all", () => waitingReviews(db, asked)),
});

export type RunReviews = ReturnType<typeof makeRunReviews>;
