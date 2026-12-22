/**
 * Judging a run: what a person is shown of it, and what they say about it outside a review. Their answer to
 * a review that waits goes through its approval gate (approval-gates.ts), which moves the run on.
 */
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { insertAnnotation } from "@factorify/annotations";
import { type ControlPlaneSqlite, sqliteAttempt } from "@factorify/runtime";
import { answerIn, criteriaIn, isNote, type Remarks, type ReviewFile, type ReviewStep, type ReviewSubject, type RunEntry } from "@factorify/sdk/protocol";
import { rewindTargetOf } from "./approval-gates";
import { runAiPassed } from "./control-plane-runs";
import { DurableWorkflowError } from "./durable-workflow-error";
import { entryWait, findEntry, listRunEntries, liveEntries } from "./run-entries";
import { isTerminalRunStatus } from "./run-state-machine";
import { runInput } from "./run-version-pin";
import { approvalGates, artifacts, runEnrichments } from "./schema";

/** What the runs domain knows of a run that is judged. */
export type RunUnderReview = Omit<ReviewSubject, "annotations" | "settings">;

const RunRows = Schema.Array(
  Schema.Struct({
    factory_id: Schema.String,
    arm_id: Schema.String,
    title: Schema.String,
    status: Schema.String,
    manifest_json: Schema.String,
    rubric_score: Schema.NullOr(Schema.Number),
    final_artifact_uri: Schema.NullOr(Schema.String),
    created_at: Schema.String,
  }),
);

const findRun = (db: ControlPlaneSqlite, runId: string) =>
  Schema.decodeUnknownSync(RunRows)(
    db.all(sql`SELECT factory_id, arm_id, title, status, manifest_json, rubric_score, final_artifact_uri, created_at
      FROM factory_runs WHERE id = ${runId}`),
  )[0];

/** The review of the run that has waited longest. */
const waitingGate = (db: ControlPlaneSqlite, runId: string) =>
  db
    .select()
    .from(approvalGates)
    .where(and(eq(approvalGates.run_id, runId), eq(approvalGates.status, "pending")))
    .orderBy(asc(approvalGates.created_at), asc(sql`rowid`))
    .limit(1)
    .get();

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
  const file = (name: string, step = returnedBy.get(name)) => ({ name, url: `/v1/artifacts/${encodeURIComponent(runId)}/${encodeURIComponent(name)}`, step: step ?? null });

  const measured = db
    .select()
    .from(runEnrichments)
    .where(and(eq(runEnrichments.run_id, runId), eq(runEnrichments.enricher_id, "core-media-probe")))
    .orderBy(asc(runEnrichments.updated_at), asc(sql`rowid`))
    .all()
    .flatMap(({ items_json, updated_at: at }) =>
      Option.getOrElse(decodeMeasured(items_json), () => []).flatMap(({ filename, mimeType, sizeBytes, step, width, height, durationSeconds }) => {
        const started = step === undefined ? undefined : startedAt.get(step);
        const current = step === undefined ? stands(filename) : named.has(filename) || (started !== undefined && started <= at);
        return current ? [{ at, file: { ...file(filename, step), mimeType, bytes: sizeBytes, width: width ?? null, height: height ?? null, seconds: durationSeconds ?? null } }] : [];
      }),
    );
  const known = new Set(measured.map((found) => found.file.name));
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

const findRunUnderReview = (db: ControlPlaneSqlite, runId: string): RunUnderReview | undefined => {
  const run = findRun(db, runId);
  if (!run) return undefined;
  const entries = listRunEntries(db, runId);
  const live = entries.filter(({ status }) => status !== "forgotten");
  const steps = reviewSteps(live);
  const files = reviewFiles(db, runId, entries);
  const gate = waitingGate(db, runId);
  const asked = gate ? findEntry(db, runId, gate.gate_id) : liveEntries(db, runId).filter(({ kind }) => kind === "review").at(-1);
  const wait = asked && entryWait(asked);
  const { show = null, page = null } = wait?.kind === "review" ? wait : {};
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
    },
    page,
    show,
    review: gate
      ? {
          approvalId: gate.id,
          name: gate.gate_id,
          // Going back to a judge would only judge the same work again.
          steps: steps.filter(({ kind }) => kind === "step" || kind === "child").map(({ name }) => name),
          sendsBackTo: rewindTargetOf(db, gate) ?? null,
        }
      : null,
    steps,
    files,
    main: mainFiles(files, show, run.final_artifact_uri),
  };
};

/** What a person says about a run without answering a review of it. */
export interface RunRemark extends Remarks {
  readonly runId: string;
  /** The run's factory. */
  readonly factoryId: string;
  /** `note` judges nothing. */
  readonly verdict: "good" | "bad" | "note";
  readonly reviewer: string;
}

const refusal = (code: DurableWorkflowError["code"], message: string) => new DurableWorkflowError({ code, message });

/** Keep a remark. A verdict also becomes the run's own, but only once the run has ended: until then its review is what decides. */
const annotateRun = (db: ControlPlaneSqlite, remark: RunRemark, at: string): { readonly id: string; readonly createdAt: string } | DurableWorkflowError => {
  const { runId, factoryId, verdict } = remark;
  const run = findRun(db, runId);
  if (!run) return refusal("not_found", `Run ${runId} not found`);
  if (run.factory_id !== factoryId) return refusal("bad_request", `Run ${runId} belongs to factory ${run.factory_id}, not ${factoryId}`);
  const gate = waitingGate(db, runId);
  if (verdict !== "note") {
    if (gate) return refusal("conflict", `Run ${runId} waits for review "${gate.gate_id}": answer it with approval ${gate.id}`);
    if (!isTerminalRunStatus(run.status)) return refusal("conflict", `Run ${runId} is ${run.status}, so it cannot be judged yet. Leave a note instead`);
    db.run(sql`UPDATE factory_runs SET human_verdict = ${verdict}, updated_at = ${at} WHERE id = ${runId}`);
  }
  return { id: insertAnnotation(db, { ...remark, review: gate?.gate_id, aiPassed: runAiPassed(db, runId), createdAt: at }), createdAt: at };
};

const attempt = sqliteAttempt((failure) => new DurableWorkflowError(failure));

/** The service behind judging runs, on the control-plane database. */
export const makeRunReviews = (db: ControlPlaneSqlite) => ({
  /** Everything a person needs to judge a run, or undefined when there is no such run. */
  subject: (runId: string): Effect.Effect<RunUnderReview | undefined, DurableWorkflowError> => attempt("tx", () => db.transaction((tx) => findRunUnderReview(tx, runId))),

  /**
   * Say something about a run outside a review. `not_found` for an unknown run, `bad_request` for a run of
   * another factory, and `conflict` for a verdict on a run that has not ended.
   */
  annotate: (remark: RunRemark): Effect.Effect<{ readonly id: string; readonly createdAt: string }, DurableWorkflowError> =>
    attempt("tx", () => db.transaction((tx) => annotateRun(tx, remark, new Date().toISOString()), { behavior: "immediate" })).pipe(
      Effect.flatMap((kept) => (kept instanceof DurableWorkflowError ? Effect.fail(kept) : Effect.succeed(kept))),
    ),
});

export type RunReviews = ReturnType<typeof makeRunReviews>;
