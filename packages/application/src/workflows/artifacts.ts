/**
 * Run artifacts: find the stored file behind `/v1/artifacts/:runId/:filename` and decide where it may
 * be served from. The HTTP surface only streams the bytes (with Range) from the place chosen here.
 */
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { Effect, Option, Schema } from "effect";
import { ATTEMPT_ACTIVITY_KIND, attemptFolder, isSafeRunId, keepFile, MEDIA_PROBE_ENRICHER, type PublishedFile, publishedFileAt, publishedPath, publishedR2Key, putR2Buffer, type R2S3Config, type RunArtifact, sha256Hex } from "@domains/factory-runs";
import { type Artifact, mimeTypeOf, type Side, textFileOf } from "@factorify/sdk/protocol";
import type { ControlPlaneError } from "../platform/schemas";
import { type ControlPlaneDeps, refuse } from "../platform/use-case";

/** Where an artifact's bytes live. A `record` has no servable bytes, so its row is returned as JSON. */
export type ArtifactSource =
  | { readonly kind: "local"; readonly path: string; readonly size: number }
  | { readonly kind: "r2"; readonly cfg: R2S3Config; readonly key: string }
  | { readonly kind: "record"; readonly artifact: RunArtifact };

interface LocatedArtifact {
  readonly mimeType: string;
  readonly source: ArtifactSource;
}

const decodeProbeItems = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Struct({ filename: Schema.optional(Schema.String) }))));

/**
 * An older worker records only the file a step returned of those it published. The others are served too,
 * once core-media-probe has named them, from the folder of the attempt that was running when it did.
 */
const findSibling = (
  deps: Pick<ControlPlaneDeps, "runArtifacts" | "runEnrichments" | "runHierarchy" | "artifactsRoot" | "r2Config">,
  runId: string,
  filename: string,
): Effect.Effect<LocatedArtifact | undefined, ControlPlaneError> =>
  Effect.gen(function* () {
    const mimeType = mimeTypeOf(filename);
    if (!/^(image|video|audio)\//.test(mimeType)) return undefined;
    const enrichments = yield* deps.runEnrichments.listForRun(runId);
    const probe = enrichments.find(
      ({ enricher_id, items_json }) =>
        enricher_id === MEDIA_PROBE_ENRICHER &&
        Option.exists(decodeProbeItems(items_json), (items) => items.some((item) => item.filename === filename)),
    );
    if (!probe) return undefined;
    const activities = yield* deps.runHierarchy.listActivities(runId);
    const during = activities
      .filter((each) => each.activity_kind === ATTEMPT_ACTIVITY_KIND && each.started_at !== null && each.started_at <= probe.created_at)
      .at(-1);
    const file = during && publishedFileAt(`${runId}/${attemptFolder(during.attempt)}/${filename}`);
    return file && { mimeType, source: yield* locatePublishedPath(deps, join(deps.artifactsRoot, publishedPath(file))) };
  });

/**
 * A local file is servable only inside the artifacts root. Fail closed: with no root on disk nothing
 * local is servable, because the URI comes from a worker and must never name an arbitrary host file.
 */
const containedLocalFile = (
  artifactsRoot: string,
  localPath: string,
): Effect.Effect<Extract<ArtifactSource, { readonly kind: "local" }>, ControlPlaneError> =>
  Effect.gen(function* () {
    if (!existsSync(localPath)) {
      return yield* refuse("not_found", "Local artifact file missing");
    }
    const realTarget = realpathSync(localPath);
    const allowedRoot = existsSync(artifactsRoot) ? realpathSync(artifactsRoot) : null;
    if (allowedRoot === null || (realTarget !== allowedRoot && !realTarget.startsWith(`${allowedRoot}${sep}`))) {
      return yield* refuse("unauthorized", "Artifact path escapes allowed artifacts root");
    }
    return { kind: "local", path: realTarget, size: statSync(realTarget).size };
  });

/**
 * A file whose record says it is in R2. One that another control plane kept in a bucket of its own is in
 * the folder here if it was brought along with its run. Else the file is not lost but the control plane is
 * set up wrongly, so this is an error of the server: a worker tries again later.
 */
const recordedInR2 = (
  { artifactsRoot, r2Config }: Pick<ControlPlaneDeps, "artifactsRoot" | "r2Config">,
  { uri, storage_key }: Pick<RunArtifact, "uri" | "storage_key">,
): Effect.Effect<Extract<ArtifactSource, { readonly kind: "local" | "r2" }>, ControlPlaneError> => {
  if (r2Config && (!uri.startsWith("r2://") || uri.startsWith(`r2://${r2Config.bucket}/`))) return Effect.succeed({ kind: "r2", cfg: r2Config, key: storage_key });
  const published = publishedFileAt(uri);
  const here = published && join(artifactsRoot, publishedPath(published));
  if (here && existsSync(here)) return containedLocalFile(artifactsRoot, here);
  const why = r2Config ? `uses another bucket, ${r2Config.bucket}` : "has no R2 settings";
  return Effect.fail(refuse("external_error", `The file is in R2 at ${uri}, and this control plane ${why}`));
};

/**
 * Where the bytes of a published file are now: at its local path, or in R2 once they have moved there.
 * What a run's journal saved keeps the `file://` address for good, and a database restored from a
 * backup has it again. A run that came from another control plane has the address it had there, so a
 * file is found by its place under this one's artifacts root, whatever folder the address names.
 * A worker without R2 may also share the folder of a control plane that has it.
 */
export const locatePublishedPath = (
  deps: Pick<ControlPlaneDeps, "runArtifacts" | "artifactsRoot" | "r2Config">,
  localPath: string,
): Effect.Effect<Exclude<ArtifactSource, { readonly kind: "record" }>, ControlPlaneError> =>
  Effect.gen(function* () {
    const { runArtifacts, artifactsRoot, r2Config } = deps;
    const published = publishedFileAt(localPath);
    if (published) {
      const here = join(artifactsRoot, publishedPath(published));
      if (existsSync(here)) return yield* containedLocalFile(artifactsRoot, here);
      const moved = yield* runArtifacts.inR2(published);
      if (moved) return yield* recordedInR2(deps, moved);
      if (!existsSync(localPath)) {
        if (r2Config) return { kind: "r2", cfg: r2Config, key: publishedR2Key(published) } as const;
        return yield* refuse("not_found", `${publishedPath(published)} is not in the artifacts folder, and this control plane has no R2 settings to look for it there`);
      }
    }
    return yield* containedLocalFile(artifactsRoot, localPath);
  });

/** Where the bytes of a recorded artifact may be served from. */
export const sourceOfRecorded = (
  deps: Pick<ControlPlaneDeps, "runArtifacts" | "artifactsRoot" | "r2Config">,
  artifact: RunArtifact,
): Effect.Effect<ArtifactSource, ControlPlaneError> => {
  if (artifact.uri.startsWith("file://")) return locatePublishedPath(deps, artifact.uri.slice("file://".length));
  if (artifact.backend === "cloudflare-r2") return recordedInR2(deps, artifact);
  return Effect.succeed({ kind: "record", artifact });
};

/** Find a run's artifact by filename and where its bytes may be served from. */
export const locateRunArtifact = (
  deps: Pick<ControlPlaneDeps, "runArtifacts" | "runEnrichments" | "runHierarchy" | "artifactsRoot" | "r2Config">,
  runId: string,
  filename: string,
): Effect.Effect<LocatedArtifact, ControlPlaneError> =>
  Effect.gen(function* () {
    if (runId.includes("..") || runId.includes("/") || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
      return yield* refuse("bad_request", "Invalid artifact path segment");
    }
    const artifact = yield* deps.runArtifacts.latestByFilename(runId, filename);
    if (!artifact) {
      const sibling = yield* findSibling(deps, runId, filename);
      if (sibling) return sibling;
      return yield* refuse("not_found", `Artifact ${runId}/${filename} not found`);
    }
    return { mimeType: artifact.mime_type, source: yield* sourceOfRecorded(deps, artifact) };
  });

/** Find a file of one side of a comparison, counted from 1. Whatever is wrong with it, the refusal does not say which run it is of. */
export const locateComparedFile = (
  deps: Parameters<typeof locateRunArtifact>[0] & Pick<ControlPlaneDeps, "runComparisons">,
  { comparisonId, side, n }: { readonly comparisonId: string; readonly side: Side; readonly n: number },
): Effect.Effect<LocatedArtifact, ControlPlaneError> => {
  const missing = refuse("not_found", `Comparison ${comparisonId} has no file ${side}/${n} to send`);
  return deps.runComparisons.file(comparisonId, side, n).pipe(
    Effect.flatMap(({ runId, filename }) => locateRunArtifact(deps, runId, filename)),
    Effect.mapError(({ code }) => (code === "not_found" ? missing : refuse(code, `File ${side}/${n} of comparison ${comparisonId} cannot be read`))),
    // A record is sent as it is stored, with the run's id in it.
    Effect.filterOrFail(({ source }) => source.kind !== "record", () => missing),
  );
};

/** A folder of a run, made if missing. A run folder that links out of the artifacts root is refused. */
export const runFolder = (artifactsRoot: string, runId: string, name: string): Effect.Effect<string, ControlPlaneError> =>
  Effect.try({
    try: () => {
      const folder = join(resolve(artifactsRoot), runId, name);
      mkdirSync(folder, { recursive: true });
      return { folder, inside: realpathSync(folder).startsWith(`${realpathSync(artifactsRoot)}${sep}`) };
    },
    catch: (err) => refuse("external_error", `Could not make the run's folder: ${String(err)}`),
  }).pipe(
    Effect.flatMap(({ folder, inside }) =>
      inside ? Effect.succeed(folder) : Effect.fail(refuse("bad_request", "The run's folder leaves the artifacts root")),
    ),
  );

/** Keep a finished file of a run that is in memory: in R2 when it is configured, else under the artifacts root. */
export const storeRunBytes = (
  { artifactsRoot, r2Config }: Pick<ControlPlaneDeps, "artifactsRoot"> & { readonly r2Config?: R2S3Config | undefined },
  { body, mimeType, ...file }: PublishedFile & { readonly body: Buffer; readonly mimeType: string },
) =>
  Effect.gen(function* () {
    const stored = { mimeType, bytes: body.byteLength, sha256: sha256Hex(body) };
    if (r2Config) {
      const { key, uri } = yield* putR2Buffer({ cfg: r2Config, key: publishedR2Key(file), body, contentType: mimeType }).pipe(
        Effect.mapError(({ message }) => refuse("external_error", message)),
      );
      return { ...stored, backend: "cloudflare-r2", storageKey: key, uri };
    }
    const folder = yield* runFolder(artifactsRoot, file.runId, file.folder);
    const { path } = yield* keepFile(folder, (partial) => Effect.as(Effect.try({ try: () => writeFileSync(partial, body), catch: String }), file)).pipe(
      Effect.mapError((why) => refuse("external_error", `Could not keep the run's file: ${why}`)),
    );
    return { ...stored, backend: "local-fs", storageKey: publishedPath(file), uri: `file://${path}` };
  });

/** Keep a run's text as a file, of the type its factory makes if that is a kind of text. */
export const storeRunText = (
  deps: Parameters<typeof storeRunBytes>[0],
  { runId, attempt, text, ...file }: { readonly runId: string; readonly attempt: number; readonly name: string; readonly text: string; readonly outputType: string },
): Effect.Effect<Artifact, ControlPlaneError> =>
  Effect.gen(function* () {
    if (!isSafeRunId(runId)) return yield* refuse("bad_request", "Unsafe run id");
    const { mimeType, ending } = textFileOf(file.outputType);
    const name = `${file.name.replace(/[^\w-]+/g, "-")}.${ending}`;
    const { uri, sha256, bytes } = yield* storeRunBytes(deps, { runId, folder: attemptFolder(attempt), name, body: Buffer.from(text), mimeType });
    return { uri, sha256, mimeType, bytes };
  });

type ByteRange =
  | { readonly kind: "whole" }
  | { readonly kind: "partial"; readonly start: number; readonly end: number }
  | { readonly kind: "unsatisfiable" };

/** Read a `Range: bytes=start-[end]` header against a file of `total` bytes. Any other form serves the whole file. */
export const parseByteRange = (rangeHeader: string | undefined, total: number): ByteRange => {
  const match = rangeHeader === undefined ? null : /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
  if (!match) return { kind: "whole" };
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
  return start >= total || start > end ? { kind: "unsatisfiable" } : { kind: "partial", start, end };
};
