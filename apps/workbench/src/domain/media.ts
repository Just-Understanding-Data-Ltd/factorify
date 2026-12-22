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

export const extractProbedItems = (
  runId: string,
  enrichments: ReadonlyArray<RunEnrichmentRow>,
): ReadonlyArray<ProbedMediaItem> => {
  const probe = enrichments.find((e) => e.enricher_id === "core-media-probe");
  if (!probe) return [];
  return parseJsonSafe(Schema.Array(ProbedMediaItemSchema), probe.items_json, []).map((it) => ({
    ...it,
    mediaUrl: artifactUrl(runId, it.filename),
  }));
};

export const resolvePrimaryMedia = (
  run: RunRow,
  artifacts: ReadonlyArray<ArtifactRow>,
  enrichments: ReadonlyArray<RunEnrichmentRow>,
): {
  readonly kind: "video" | "carousel" | "image" | "audio" | "text" | "none";
  readonly url: string | null;
  readonly slides: ReadonlyArray<ProbedMediaItem>;
  readonly probeSummary: ProbedMediaItem | null;
} => {
  const probed = extractProbedItems(run.id, enrichments);
  const imageSlides = probed.filter((p) => p.mediaKind === "image" && p.filename);
  const [firstSlide] = imageSlides;
  if (firstSlide && imageSlides.length > 1) {
    return { kind: "carousel", url: firstSlide.mediaUrl, slides: imageSlides, probeSummary: firstSlide };
  }

  const finalArt =
    artifacts.find((a) => a.retention_class === "final") ??
    artifacts.find((a) => a.retention_class !== "attachment") ??
    null;

  const fallbackUrl = finalArt
    ? artifactUrl(run.id, finalArt.filename)
    : run.final_artifact_uri
      ? artifactUrl(run.id, storedFilename(run.final_artifact_uri))
      : null;

  const mime = finalArt?.mime_type ?? probed[0]?.mimeType ?? "";
  if (mime.startsWith("video/") || fallbackUrl?.endsWith(".mp4") || fallbackUrl?.endsWith(".webm")) {
    return { kind: "video", url: fallbackUrl, slides: [], probeSummary: probed[0] ?? null };
  }
  if (firstSlide && imageSlides.length === 1) {
    return { kind: "image", url: firstSlide.mediaUrl, slides: imageSlides, probeSummary: firstSlide };
  }
  if (mime.startsWith("image/") && fallbackUrl) {
    return { kind: "image", url: fallbackUrl, slides: [], probeSummary: probed[0] ?? null };
  }
  if (mime.startsWith("audio/") && fallbackUrl) {
    return { kind: "audio", url: fallbackUrl, slides: [], probeSummary: probed[0] ?? null };
  }
  if ((mime.startsWith("text/") || mime === "application/json") && fallbackUrl) {
    return { kind: "text", url: fallbackUrl, slides: [], probeSummary: probed[0] ?? null };
  }
  return { kind: "none", url: fallbackUrl, slides: [], probeSummary: probed[0] ?? null };
};
