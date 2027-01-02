/**
 * Run artifacts on the control-plane SQLite database: the files a run's stages produced and the
 * images and clips an operator uploaded to it. The free functions take the caller's Drizzle handle,
 * so they join its transaction.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, newId, refuse } from "@factorify/runtime";
import type { Artifact, Remarks } from "@factorify/sdk/protocol";
import { artifactUrl, foldName, PLACE_SQL, placeOf, type PublishedFile, publishedFileAt, publishedPath } from "./published-file";
import { ATTACHMENT_ENDINGS } from "./run-requests";
import type { AttachmentRef } from "./run-row-schemas";
import { artifacts } from "./schema";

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

/** A file a step made, as a worker reports it: where it was stored, and what it holds. */
interface StepOutput extends Artifact {
  readonly runId: string;
}

/** How many attachments one resume or agent turn may carry. */
export const MAX_RUN_ATTACHMENTS = 20;

/** Record an artifact against a run at `at`, in the caller's transaction. */
export const recordArtifact = (db: ControlPlaneSqlite, input: RunArtifactInput, at: string): RunArtifact =>
  db
    .insert(artifacts)
    .values({
      id: input.id ?? newId("art"),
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

const place = sql.raw(PLACE_SQL);

/**
 * What was recorded of a published file, newest first, by any run: a parent records what its child
 * returned as its own. `named` has its address, whatever the path to the artifacts folder was on the
 * machine that wrote it. `lookalikes` have one that a disk which ignores case takes for the same.
 */
export const recordsOfPublished = (
  db: ControlPlaneSqlite,
  file: PublishedFile,
): { readonly named: ReadonlyArray<RunArtifact>; readonly lookalikes: ReadonlyArray<RunArtifact> } => {
  const path = publishedPath(file);
  const near = db
    .select()
    .from(artifacts)
    // SQLite only knows the case of ASCII letters, so the run's other names are compared below.
    .where(sql`(uri LIKE 'file://%' OR uri LIKE 'r2://%')
      AND (${place} = ${path.toLowerCase()} OR (run_id = ${file.runId} AND ${place} GLOB '*[^ -~]*'))`)
    .orderBy(desc(artifacts.created_at))
    .all();
  return {
    named: near.filter(({ uri }) => placeOf(uri) === path),
    lookalikes: near.filter(({ uri }) => placeOf(uri) !== path && foldName(placeOf(uri)) === foldName(path)),
  };
};

const recordInR2 = (db: ControlPlaneSqlite, file: PublishedFile, sha256?: string): RunArtifact | undefined =>
  recordsOfPublished(db, file).named.find((record) => record.uri.startsWith("r2://") && (sha256 === undefined || record.sha256 === sha256));

/**
 * Where a file that a step returned is now. A run's journal keeps the address that the file had then: after it has
 * moved to R2, and after the run was brought in from a control plane that kept its files in another bucket.
 */
export const currentAddress = (db: ControlPlaneSqlite, { uri, sha256 }: Pick<Artifact, "uri" | "sha256">): string => {
  const file = /^(?:file|r2):\/\//.test(uri) ? publishedFileAt(uri) : undefined;
  return (file && recordInR2(db, file, sha256)?.uri) ?? uri;
};

/**
 * Record a file a step made, in the caller's transaction. An `r2://bucket/key` URI is stored
 * in R2 under its key; any other URI is a local file, keyed by its filename. A file the run already
 * recorded is returned as it is, also when it has moved to R2 since.
 */
export const recordStepOutput = (db: ControlPlaneSqlite, output: StepOutput, at: string): RunArtifact => {
  const uri = currentAddress(db, output);
  const recorded = db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.run_id, output.runId), eq(artifacts.uri, uri), eq(artifacts.sha256, output.sha256)))
    .get();
  if (recorded) return recorded;
  const filename = uri.split("/").pop() ?? "output.bin";
  const inR2 = uri.startsWith("r2://");
  return recordArtifact(
    db,
    {
      runId: output.runId,
      filename,
      mimeType: output.mimeType,
      backend: inR2 ? "cloudflare-r2" : "local-fs",
      storageKey: inR2 ? uri.replace(/^r2:\/\/[^/]+\//, "") : filename,
      uri,
      sha256: output.sha256,
      bytes: output.bytes,
      retentionClass: "final",
    },
    at,
  );
};

/**
 * Artifacts of a run that may be pruned because they are neither operator attachments nor among `keepUris`
 * (compared both by exact URI and by published relative path, so a file that moved from disk to R2 still matches).
 */
export const pruneableRunArtifacts = (
  recorded: ReadonlyArray<RunArtifact>,
  keepUris: ReadonlyArray<string>,
): ReadonlyArray<RunArtifact> => {
  const exact = new Set(keepUris);
  const places = new Set(keepUris.map(placeOf).filter((place) => place !== ""));
  return recorded.filter(
    (artifact) =>
      artifact.retention_class !== "attachment" &&
      !exact.has(artifact.uri) &&
      !places.has(placeOf(artifact.uri)),
  );
};

/** Delete the named artifacts of a run, in the caller's transaction. */
export const deleteRunArtifacts = (db: ControlPlaneSqlite, runId: string, ids: ReadonlyArray<string>): void => {
  if (ids.length === 0) return;
  db.delete(artifacts).where(and(eq(artifacts.run_id, runId), inArray(artifacts.id, ids))).run();
};

/** One artifact of a run, or undefined when the run has no artifact with that id. */
const findRunArtifact = (db: ControlPlaneSqlite, runId: string, artifactId: string): RunArtifact | undefined =>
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
  per: "resume" | "turn" | "review",
): { readonly ok: true; readonly attachments: ReadonlyArray<AttachmentRef> } | { readonly ok: false; readonly message: string } => {
  if (artifactIds.length > MAX_RUN_ATTACHMENTS) {
    return { ok: false, message: `At most ${MAX_RUN_ATTACHMENTS} attachments are allowed per ${per}` };
  }
  const attachments: Array<AttachmentRef> = [];
  for (const artifactId of artifactIds) {
    const artifact = findRunArtifact(db, runId, artifactId);
    if (!artifact) return { ok: false, message: `Attachment "${artifactId}" not found for run "${runId}"` };
    if (!ATTACHMENT_ENDINGS.has(artifact.mime_type)) {
      return { ok: false, message: `Attachment "${artifactId}" has unsupported MIME type "${artifact.mime_type}"` };
    }
    attachments.push({
      artifactId: artifact.id,
      mimeType: artifact.mime_type,
      filename: artifact.filename,
      mediaUrl: artifactUrl(runId, artifact.filename),
      bytes: artifact.bytes,
      sha256: artifact.sha256,
    });
  }
  return { ok: true, attachments };
};

/**
 * What a reviewer says of a run, with its attachments as the control plane knows them. Each is looked up by its
 * `artifactId`, and nothing else of what was sent is believed. One that is no picture or film of this run is refused
 * with `bad_request`. Joins the caller's transaction.
 */
export const withOwnAttachments = <Said extends Remarks>(db: ControlPlaneSqlite, runId: string, said: Said): Said | ControlPlaneError => {
  if (said.attachments === undefined) return said;
  const resolved = resolveRunAttachments(db, runId, said.attachments.map(({ artifactId }) => artifactId), "review");
  if (!resolved.ok) return refuse("bad_request", resolved.message);
  const attachments = resolved.attachments.map(({ artifactId, filename, mediaUrl, mimeType, bytes, sha256 }) => ({ artifactId, name: filename, url: mediaUrl, mimeType, bytes, sha256 }));
  return { ...said, attachments };
};

/** The run artifacts service on the control-plane database. */
export const makeRunArtifacts = (db: ControlPlaneSqlite) => ({
  /** Record an artifact against a run, created now. */
  record: (input: RunArtifactInput): Effect.Effect<RunArtifact, ControlPlaneError> =>
    attempt("run", () => recordArtifact(db, input, new Date().toISOString())),

  /** The run's most recent artifact with that filename. */
  latestByFilename: (runId: string, filename: string): Effect.Effect<RunArtifact | undefined, ControlPlaneError> =>
    attempt("get", () =>
      db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.run_id, runId), eq(artifacts.filename, filename)))
        .orderBy(desc(artifacts.created_at))
        .limit(1)
        .get(),
    ),

  /** The newest record that says a published file is in R2. */
  inR2: (file: PublishedFile): Effect.Effect<RunArtifact | undefined, ControlPlaneError> => attempt("all", () => recordInR2(db, file)),

  /** A run's artifacts, newest first. */
  listForRun: (runId: string): Effect.Effect<ReadonlyArray<RunArtifact>, ControlPlaneError> =>
    attempt("all", () =>
      db.select().from(artifacts).where(eq(artifacts.run_id, runId)).orderBy(desc(artifacts.created_at)).all(),
    ),
});

export type RunArtifacts = ReturnType<typeof makeRunArtifacts>;
