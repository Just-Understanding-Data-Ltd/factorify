/** The size and length of a published picture, video or sound, which the workbench shows beside it. */
import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { MEDIA_PROBE_ENRICHER } from "@factorify/application/control-plane/worker";
import { type AspectRatio, classifyAspectRatio, type MediaProbe, type MediaUnreadable, probeMediaWith, ProgramFailed, type RunProgram } from "@factorify/media-core/probe";
import { buildSanitizedOAuthEnv, runProcess } from "@factorify/provider-core/node";
import { type Artifact, mimeTypeOf } from "@factorify/sdk/protocol";
import { Effect } from "effect";
import type { WorkSite } from "./step-work";

/** Labels are extra: a slow probe or control plane may not hold a step up for longer. */
const TIMEOUT = "20 seconds";

type LabelKind = MediaProbe["kind"];

/** What the workbench reads of one file. What is not known is left out. */
interface MediaLabel {
  readonly index: number;
  readonly filename: string;
  readonly mediaKind: LabelKind;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly aspectRatioCategory?: AspectRatio;
  readonly durationSeconds?: number;
  readonly fps?: number;
  readonly hasVideo: boolean;
  readonly hasAudio: boolean;
  readonly videoCodec?: string;
  readonly audioCodec?: string;
  readonly bitrate?: number;
}

/** A program of this machine, run as a step's own commands are: in a group of its own, and stopped when its time is up. */
const programsIn =
  (folder: string): RunProgram =>
  ({ command: [bin, ...args], timeoutSec }) => {
    let printed = "";
    return runProcess({
      process: { bin, args, env: buildSanitizedOAuthEnv(process.env) },
      cwd: folder,
      timeoutMs: timeoutSec * 1000,
      onStdout: (piece) => {
        printed += piece;
      },
    }).pipe(
      Effect.flatMap((end) => {
        if (end === null || end.exitCode === null) return Effect.fail(new ProgramFailed({ reason: "not_started", message: end?.stderr ?? "" }));
        if (end.timedOut || end.hungAfterMs !== undefined) return Effect.fail(new ProgramFailed({ reason: "timed_out", message: end.stderr }));
        return end.exitCode === 0 ? Effect.succeed(printed) : Effect.fail(new ProgramFailed({ reason: "failed", message: end.stderr }));
      }),
    );
  };

/** The type of a picture as its bytes say it, whatever its name says. */
const TYPE_OF_STILL: Readonly<Record<string, string>> = { png_pipe: "image/png", jpeg_pipe: "image/jpeg", webp_pipe: "image/webp", gif: "image/gif" };

const hundredths = (value: number): number => Math.round(value * 100) / 100;

const labelOf = (named: Pick<MediaLabel, "index" | "filename" | "mimeType">, probe: MediaProbe): MediaLabel => {
  const { kind, picture, sound, cover, roundedSeconds, bitrate } = probe;
  const { width, height } = picture ?? cover ?? {};
  const aspect = picture?.aspect ?? (cover === null ? undefined : classifyAspectRatio(cover.width, cover.height));
  const hasVideo = kind === "video";
  const fps = picture?.framesPerSecond ?? null;
  const videoCodec = hasVideo ? picture?.codec : undefined;
  return {
    ...named,
    mediaKind: kind,
    mimeType: (kind === "image" ? TYPE_OF_STILL[probe.container ?? ""] : undefined) ?? named.mimeType,
    sizeBytes: probe.sizeBytes,
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(aspect ? { aspectRatioCategory: aspect } : {}),
    ...(roundedSeconds === null ? {} : { durationSeconds: roundedSeconds }),
    ...(hasVideo && fps !== null ? { fps: hundredths(fps) } : {}),
    hasVideo,
    hasAudio: sound !== null,
    ...(videoCodec ? { videoCodec } : {}),
    ...(sound?.codec ? { audioCodec: sound.codec } : {}),
    ...(bitrate === null ? {} : { bitrate }),
  };
};

/** A file that could not be probed is still labelled, with what its name says of it. */
const labelByName = (path: string, named: Pick<MediaLabel, "index" | "filename" | "mimeType">, { reason }: MediaUnreadable): MediaLabel => {
  const stat = statSync(path, { throwIfNoEntry: false });
  const still = { ...named, sizeBytes: stat?.isFile() ? stat.size : 0, hasVideo: false, hasAudio: false };
  const { mimeType } = named;
  if (reason === "no_file") return { ...still, mediaKind: "other" };
  if (reason === "no_answer") return { ...still, mediaKind: mimeType.startsWith("image/") ? "image" : "other" };
  const mediaKind = (["video", "image", "audio"] as const).find((kind) => mimeType.startsWith(`${kind}/`)) ?? "other";
  return { ...still, mediaKind, hasVideo: mediaKind === "video", hasAudio: mediaKind === "audio" };
};

/** The label of one file. `mimeType` is what its name says it is. */
export const labelMediaFile = (path: string, index: number, mimeType: string): Effect.Effect<MediaLabel> => {
  const named = { index, filename: basename(path), mimeType };
  return probeMediaWith(programsIn(resolve(path, "..")))({ path, mimeType }).pipe(
    Effect.map((probe) => labelOf(named, probe)),
    Effect.catchTag("MediaUnreadable", (unreadable) => Effect.succeed(labelByName(path, named, unreadable))),
  );
};

/** Measure the file and tell the control plane. Whatever goes wrong here, the file is published. */
export const labelMedia = ({ run, stageId, folder, client }: Pick<WorkSite, "run" | "stageId" | "folder" | "client">, file: string, artifact: Artifact): Effect.Effect<void> => {
  if (!/^(?:image|video|audio)\//.test(artifact.mimeType)) return Effect.void;
  const path = resolve(folder, file);
  return labelMediaFile(path, 0, mimeTypeOf(path)).pipe(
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
