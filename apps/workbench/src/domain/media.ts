import { Schema } from "effect";
import { parseJsonSafe } from "../lib/format";
import type { ArtifactRow, RunEnrichmentRow, RunRow } from "./types";

/**
 * One item of the core-media-probe enrichment's items_json, as the studio worker writes it
 * (packages/domains/factory-runs MediaItemProbe).
 */
const ProbedMediaItemSchema = Schema.Struct({
  index: Schema.Number,
  filename: Schema.String,
  mediaKind: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  width: Schema.optionalKey(Schema.Number),
  height: Schema.optionalKey(Schema.Number),
  aspectRatioCategory: Schema.optionalKey(Schema.String),
  durationSeconds: Schema.optionalKey(Schema.Number),
  fps: Schema.optionalKey(Schema.Number),
});

export type ProbedMediaItem = typeof ProbedMediaItemSchema.Type & { readonly mediaUrl: string };

/** Where the control plane serves a run's file. */
export const artifactUrl = (runId: string, filename: string): string =>
  `/v1/artifacts/${encodeURIComponent(runId)}/${encodeURIComponent(filename)}`;

/** The name a file was stored under: the end of its storage URI. */
export const storedFilename = (uri: string): string => uri.slice(uri.lastIndexOf("/") + 1);

/** Every file of the run that was measured, oldest first: a worker labels each file it publishes. */
const probedItems = (runId: string, enrichments: ReadonlyArray<RunEnrichmentRow>): ReadonlyArray<ProbedMediaItem> =>
  enrichments
    .filter((e) => e.enricher_id === "core-media-probe")
    .reverse()
    .flatMap((e) => parseJsonSafe(Schema.Array(ProbedMediaItemSchema), e.items_json, []))
    .map((item) => ({ ...item, mediaUrl: artifactUrl(runId, item.filename) }));

interface PrimaryMedia {
  readonly kind: "video" | "carousel" | "image" | "audio" | "none";
  readonly url: string | null;
  readonly slides: ReadonlyArray<ProbedMediaItem>;
  readonly probeSummary: ProbedMediaItem | null;
}

/**
 * What to show of a run: its final file when that is a film, a picture or a sound, else the newest
 * film or sound it published, else all its pictures.
 */
export const resolvePrimaryMedia = (
  run: RunRow,
  artifacts: ReadonlyArray<ArtifactRow>,
  enrichments: ReadonlyArray<RunEnrichmentRow>,
): PrimaryMedia => {
  const probed = probedItems(run.id, enrichments);
  const show = (filename: string, mimeType: string): PrimaryMedia | null => {
    const kind = (["video", "image", "audio"] as const).find((media) => mimeType.startsWith(`${media}/`));
    return kind === undefined
      ? null
      : { kind, url: artifactUrl(run.id, filename), slides: [], probeSummary: probed.find((item) => item.filename === filename) ?? null };
  };
  const published = artifacts.filter((a) => a.retention_class !== "attachment");
  const final = published.find((a) => a.uri === run.final_artifact_uri);
  const finalMedia = final ? show(final.filename, final.mime_type) : null;
  if (finalMedia) return finalMedia;

  const slides = probed.filter((item) => item.mediaKind === "image");
  const [firstSlide] = slides;
  const newest = probed.at(-1);
  if (firstSlide && newest?.mediaKind === "image" && slides.length > 1) {
    return { kind: "carousel", url: firstSlide.mediaUrl, slides, probeSummary: firstSlide };
  }
  // A file without a label still has its record.
  const [file] = [newest && show(newest.filename, newest.mimeType), ...published.map((a) => show(a.filename, a.mime_type))].filter((media) => media != null);
  return file ?? { kind: "none", url: final ? artifactUrl(run.id, final.filename) : null, slides: [], probeSummary: null };
};
