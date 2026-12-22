/**
 * Run artifacts on the control-plane SQLite database: the files a run's stages produced and the
 * images and clips an operator uploaded to it. The free functions take the caller's Drizzle handle,
 * so they join its transaction.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { Data, Effect } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { artifacts } from "./schema.control-plane";

export type RunArtifact = typeof artifacts.$inferSelect;

/** An artifact to record against a run. Without an id, one is generated. */
export interface RunArtifactInput {
  readonly id?: string | undefined;
  readonly runId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly backend: string;
  readonly storageKey: string;
  readonly uri: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly retentionClass: string;
}

/** A stage's output as a worker reports it: where it was stored, and what it holds. */
export interface StageOutput {
  readonly runId: string;
  readonly uri: string;
  readonly sha256: string;
  readonly mimeType?: string | undefined;
  readonly bytes?: number | undefined;
}

/** An artifact attached to a resume or an agent turn, as its message's attachments_json stores it. */
export interface RunAttachment {
  readonly artifactId: string;
  readonly mimeType: string;
  readonly filename: string;
  readonly mediaUrl: string;
  readonly bytes: number;
  readonly sha256: string;
}

export class RunArtifactError extends Data.TaggedError("RunArtifactError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

/** How many attachments one resume or agent turn may carry. */
export const MAX_RUN_ATTACHMENTS = 20;

const ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "video/mp4",
  "video/webm",
]);

const newArtifactId = (): string => `art_${randomUUID().slice(0, 12)}`;

/** Record an artifact against a run at `at`, in the caller's transaction. */
export const recordArtifact = (db: ControlPlaneSqlite, input: RunArtifactInput, at: string): RunArtifact =>
  db
    .insert(artifacts)
    .values({
      id: input.id ?? newArtifactId(),
      run_id: input.runId,
      filename: input.filename,
      mime_type: input.mimeType,
      backend: input.backend,
      storage_key: input.storageKey,
      uri: input.uri,
      sha256: input.sha256,
      bytes: input.bytes,
      retention_class: input.retentionClass,
      created_at: at,
    })
    .returning()
    .get();

/**
 * Record a stage's final output, in the caller's transaction. An `r2://bucket/key` URI is stored
 * in R2 under its key; any other URI is a local file, keyed by its filename. A file the run already
 * recorded is returned as it is.
 */
export const recordStageOutput = (db: ControlPlaneSqlite, output: StageOutput, at: string): RunArtifact => {
  const recorded = db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.run_id, output.runId), eq(artifacts.uri, output.uri), eq(artifacts.sha256, output.sha256)))
    .get();
  if (recorded) return recorded;
  const filename = output.uri.split("/").pop() ?? "output.bin";
  const inR2 = output.uri.startsWith("r2://");
  return recordArtifact(
    db,
    {
      runId: output.runId,
      filename,
      mimeType: output.mimeType ?? "application/octet-stream",
      backend: inR2 ? "cloudflare-r2" : "local-fs",
      storageKey: inR2 ? output.uri.replace(/^r2:\/\/[^/]+\//, "") : filename,
      uri: output.uri,
      sha256: output.sha256,
      bytes: output.bytes ?? 0,
      retentionClass: "final",
    },
    at,
  );
};

/** One artifact of a run, or undefined when the run has no artifact with that id. */
export const findRunArtifact = (db: ControlPlaneSqlite, runId: string, artifactId: string): RunArtifact | undefined =>
  db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.id, artifactId), eq(artifacts.run_id, runId)))
    .get();

/** The images and clips uploaded to a run, oldest first. */
export const listRunAttachmentArtifacts = (db: ControlPlaneSqlite, runId: string): ReadonlyArray<RunArtifact> =>
  db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.run_id, runId), eq(artifacts.retention_class, "attachment")))
    .orderBy(asc(artifacts.created_at))
    .all();

/**
 * The run's artifacts named for a resume or an agent turn, in the order given: each must belong to
 * the run and be an image or a clip, and there may be at most MAX_RUN_ATTACHMENTS.
 */
export const resolveRunAttachments = (
  db: ControlPlaneSqlite,
  runId: string,
  artifactIds: ReadonlyArray<string>,
  per: "resume" | "turn",
): { readonly ok: true; readonly attachments: ReadonlyArray<RunAttachment> } | { readonly ok: false; readonly message: string } => {
  if (artifactIds.length > MAX_RUN_ATTACHMENTS) {
    return { ok: false, message: `At most ${MAX_RUN_ATTACHMENTS} attachments are allowed per ${per}` };
  }
  const attachments: Array<RunAttachment> = [];
  for (const artifactId of artifactIds) {
    const artifact = findRunArtifact(db, runId, artifactId);
    if (!artifact) return { ok: false, message: `Attachment "${artifactId}" not found for run "${runId}"` };
    if (!ATTACHMENT_MIME_TYPES.has(artifact.mime_type)) {
      return { ok: false, message: `Attachment "${artifactId}" has unsupported MIME type "${artifact.mime_type}"` };
    }
    attachments.push({
      artifactId: artifact.id,
      mimeType: artifact.mime_type,
      filename: artifact.filename,
      mediaUrl: `/v1/artifacts/${encodeURIComponent(runId)}/${encodeURIComponent(artifact.filename)}`,
      bytes: artifact.bytes,
      sha256: artifact.sha256,
    });
  }
  return { ok: true, attachments };
};

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, RunArtifactError> =>
  Effect.try({
    try: body,
    catch: (err) => new RunArtifactError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** The run artifacts service on the control-plane database. */
export const makeRunArtifacts = (db: ControlPlaneSqlite) => ({
  /** Record an artifact against a run, created now. */
  record: (input: RunArtifactInput): Effect.Effect<RunArtifact, RunArtifactError> =>
    attempt("run", () => recordArtifact(db, input, new Date().toISOString())),

  /** The run's most recent artifact with that filename. */
  latestByFilename: (runId: string, filename: string): Effect.Effect<RunArtifact | undefined, RunArtifactError> =>
    attempt("get", () =>
      db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.run_id, runId), eq(artifacts.filename, filename)))
        .orderBy(desc(artifacts.created_at))
        .limit(1)
        .get(),
    ),

  /** A run's artifacts, newest first. */
  listForRun: (runId: string): Effect.Effect<ReadonlyArray<RunArtifact>, RunArtifactError> =>
    attempt("all", () =>
      db.select().from(artifacts).where(eq(artifacts.run_id, runId)).orderBy(desc(artifacts.created_at)).all(),
    ),
});

export type RunArtifacts = ReturnType<typeof makeRunArtifacts>;
