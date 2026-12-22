/**
 * Run artifacts: find the stored file behind `/v1/artifacts/:runId/:filename` and decide where it may
 * be served from. The HTTP surface only streams the bytes (with Range) from the place chosen here.
 */
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { Effect, Schema } from "effect";
import { isSafeRunId, type RunArtifact, sha256Hex } from "@tx-agent-kit/factory-runs";
import { putR2Buffer, type R2S3Config } from "./adapters";
import { ControlPlaneError } from "./schemas";
import { type ControlPlaneDeps, fromDomainError } from "./use-case";

/** Where an artifact's bytes live. `record` has no servable bytes, so its row is returned as JSON. */
export type ArtifactSource =
  | { readonly kind: "local"; readonly path: string; readonly size: number }
  | { readonly kind: "r2"; readonly cfg: R2S3Config; readonly key: string }
  | { readonly kind: "record" };

export interface LocatedArtifact {
  readonly artifact: RunArtifact;
  readonly source: ArtifactSource;
}

const SIBLING_FILENAME = /^[a-zA-Z0-9._-]{1,80}\.(png|jpg|jpeg|webp|gif|mp4|webm|mp3|wav|json|md)$/;

const SIBLING_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".json": "application/json",
  ".md": "text/markdown",
};

const ProbeItemsJson = Schema.fromJsonString(Schema.Array(Schema.Struct({ filename: Schema.optional(Schema.String) })));

/** The output filenames the core-media-probe enricher recorded for a run; malformed JSON names none. */
const probedFilenames = (itemsJson: string | undefined): Effect.Effect<ReadonlyArray<string>> =>
  itemsJson
    ? Schema.decodeEffect(ProbeItemsJson)(itemsJson).pipe(
        Effect.map((items) => items.flatMap((item) => (item.filename ? [item.filename] : []))),
        Effect.catch(() => Effect.succeed([])),
      )
    : Effect.succeed([]);

/**
 * A multi-output stage records one primary artifact; its siblings are served from the same folder
 * or R2 prefix, but only the filenames core-media-probe recorded for the run.
 */
const findSiblingArtifact = (
  deps: Pick<ControlPlaneDeps, "runArtifacts" | "enrichmentRepo" | "r2Config">,
  runId: string,
  filename: string,
): Effect.Effect<RunArtifact | undefined, ControlPlaneError> =>
  Effect.gen(function* () {
    if (!SIBLING_FILENAME.test(filename)) return undefined;
    const enrichments = yield* deps.enrichmentRepo.listForRun(runId).pipe(Effect.mapError(fromDomainError));
    const probeRow = enrichments.find((e) => e.enricher_id === "core-media-probe");
    const allowed = yield* probedFilenames(probeRow?.items_json);
    if (!allowed.includes(filename)) return undefined;
    const runArtifacts = yield* deps.runArtifacts.listForRun(runId).pipe(Effect.mapError(fromDomainError));
    const mimeType = SIBLING_MIME[filename.slice(filename.lastIndexOf(".")).toLowerCase()] ?? "text/markdown";
    const r2Config = deps.r2Config;
    const primaryR2 = r2Config ? runArtifacts.find((a) => a.backend === "cloudflare-r2") : undefined;
    if (primaryR2 && r2Config) {
      const slashIdx = primaryR2.storage_key.lastIndexOf("/");
      const prefix = slashIdx >= 0 ? primaryR2.storage_key.slice(0, slashIdx + 1) : `runs/${runId}/`;
      const key = `${prefix}${filename}`;
      return { ...primaryR2, storage_key: key, uri: `r2://${r2Config.bucket}/${key}`, mime_type: mimeType };
    }
    const primaryLocal = runArtifacts.find((a) => a.uri.startsWith("file://"));
    if (!primaryLocal) return undefined;
    const localPath = join(dirname(primaryLocal.uri.slice("file://".length)), filename);
    return { ...primaryLocal, storage_key: localPath, uri: `file://${localPath}`, mime_type: mimeType };
  });

/**
 * A local file is servable only inside the artifacts root. Fail closed: with no root on disk nothing
 * local is servable, because the URI comes from a worker and must never name an arbitrary host file.
 */
const containedLocalFile = (
  artifactsRoot: string,
  localPath: string,
): Effect.Effect<{ readonly path: string; readonly size: number }, ControlPlaneError> =>
  Effect.gen(function* () {
    if (!existsSync(localPath)) {
      return yield* new ControlPlaneError({ code: "not_found", message: "Local artifact file missing" });
    }
    const realTarget = realpathSync(localPath);
    const allowedRoot = existsSync(artifactsRoot) ? realpathSync(artifactsRoot) : null;
    if (allowedRoot === null || (realTarget !== allowedRoot && !realTarget.startsWith(`${allowedRoot}${sep}`))) {
      return yield* new ControlPlaneError({ code: "unauthorized", message: "Artifact path escapes allowed artifacts root" });
    }
    return { path: realTarget, size: statSync(realTarget).size };
  });

/** Find a run's artifact by filename and where its bytes may be served from. */
export const locateRunArtifact = (
  deps: Pick<ControlPlaneDeps, "runArtifacts" | "enrichmentRepo" | "artifactsRoot" | "r2Config">,
  runId: string,
  filename: string,
): Effect.Effect<LocatedArtifact, ControlPlaneError> =>
  Effect.gen(function* () {
    if (runId.includes("..") || runId.includes("/") || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
      return yield* new ControlPlaneError({ code: "bad_request", message: "Invalid artifact path segment" });
    }
    const artifact =
      (yield* deps.runArtifacts.latestByFilename(runId, filename).pipe(Effect.mapError(fromDomainError))) ??
      (yield* findSiblingArtifact(deps, runId, filename));
    if (!artifact) {
      return yield* new ControlPlaneError({ code: "not_found", message: `Artifact ${runId}/${filename} not found` });
    }
    if (artifact.uri.startsWith("file://")) {
      const file = yield* containedLocalFile(deps.artifactsRoot, artifact.uri.slice("file://".length));
      return { artifact, source: { kind: "local", ...file } };
    }
    if (artifact.backend === "cloudflare-r2" && deps.r2Config) {
      return { artifact, source: { kind: "r2", cfg: deps.r2Config, key: artifact.storage_key } };
    }
    return { artifact, source: { kind: "record" } };
  });

/** Keep a run's text as a file: in R2 when it is configured, else under the artifacts root. */
export const storeRunText = (
  deps: Pick<ControlPlaneDeps, "artifactsRoot"> & { readonly r2Config?: R2S3Config | undefined },
  file: { readonly runId: string; readonly attempt: number; readonly name: string; readonly text: string; readonly json: boolean },
): Effect.Effect<{ readonly uri: string; readonly sha256: string; readonly mimeType: string; readonly bytes: number }, ControlPlaneError> =>
  Effect.gen(function* () {
    if (!isSafeRunId(file.runId)) return yield* new ControlPlaneError({ code: "bad_request", message: "Unsafe run id" });
    const body = Buffer.from(file.text);
    const filename = `${file.name.replace(/[^\w-]+/g, "-")}.${file.json ? "json" : "md"}`;
    const folder = `attempt-${file.attempt}`;
    const stored = { sha256: sha256Hex(body), mimeType: file.json ? "application/json" : "text/markdown", bytes: body.byteLength };
    if (deps.r2Config) {
      const { uri } = yield* putR2Buffer({
        cfg: deps.r2Config,
        key: `runs/${file.runId}/${folder}/${filename}`,
        body,
        contentType: stored.mimeType,
      }).pipe(Effect.mapError(({ message }) => new ControlPlaneError({ code: "external_error", message })));
      return { ...stored, uri };
    }
    const path = join(deps.artifactsRoot, file.runId, folder, filename);
    yield* Effect.try({
      try: () => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, body);
      },
      catch: (err) =>
        new ControlPlaneError({ code: "external_error", message: `Could not keep the run's output: ${err instanceof Error ? err.message : String(err)}` }),
    });
    return { ...stored, uri: `file://${path}` };
  });

export type ByteRange =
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
