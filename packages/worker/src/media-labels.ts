/** The size and length of a published picture, video or sound, which the workbench shows beside it. */
import { resolve } from "node:path";
import { MEDIA_PROBE_ENRICHER } from "@factorify/application/control-plane/worker";
import { probeSingleMediaFile } from "@factorify/media-core/probe";
import { type Artifact, mimeTypeOf } from "@factorify/sdk/protocol";
import { Effect } from "effect";
import type { WorkSite } from "./step-work";

/** Labels are extra: a slow probe or control plane may not hold a step up for longer. */
const TIMEOUT = "20 seconds";

/** Measure the file and tell the control plane. Whatever goes wrong here, the file is published. */
export const labelMedia = ({ run, stageId, folder, client }: Pick<WorkSite, "run" | "stageId" | "folder" | "client">, file: string, artifact: Artifact): Effect.Effect<void> => {
  if (!/^(?:image|video|audio)\//.test(artifact.mimeType)) return Effect.void;
  const path = resolve(folder, file);
  return probeSingleMediaFile(path, 0, mimeTypeOf(path)).pipe(
    Effect.flatMap((probed) => {
      const { mediaKind, aspectRatioCategory, sizeBytes, durationSeconds = 0, hasVideo, hasAudio } = probed;
      const aspectRatios = aspectRatioCategory === undefined ? [] : [aspectRatioCategory];
      return client.upsertEnrichment(run.id, {
        enricherId: MEDIA_PROBE_ENRICHER,
        artifactSha256: artifact.sha256,
        tags: [mediaKind, ...aspectRatios],
        // The workbench finds the file by the name it was stored under.
        itemsJson: JSON.stringify([{ ...probed, filename: artifact.uri.slice(artifact.uri.lastIndexOf("/") + 1), step: stageId }]),
        featuresJson: JSON.stringify({
          itemCount: 1,
          totalBytes: sizeBytes,
          totalDurationSeconds: durationSeconds,
          mediaKinds: [mediaKind],
          aspectRatios,
          hasAnyVideo: hasVideo,
          hasAnyAudio: hasAudio,
        }),
      });
    }),
    Effect.timeout(TIMEOUT),
    Effect.catchCause((cause) => Effect.logWarning(`No size or length for ${file} of run ${run.id}`, cause)),
  );
};
