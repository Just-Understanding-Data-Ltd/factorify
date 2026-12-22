import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { MediaProvider } from "@tx-agent-kit/media-core";
import { Effect, Option, Schema } from "effect";
import {
  type ClaimSpendLimits,
  isSafeRunId,
  type MediaItemProbe,
  paidCallRefusal,
  probeMediaItems,
  probeSingleMediaFile,
  putR2Buffer,
  sha256Hex,
} from "@tx-agent-kit/application/control-plane/worker";
import type { ClaimedRun } from "./client";
import { verifyStagedAssets } from "./stage-assets";

export interface ExecutionOutcome {
  readonly ok: boolean;
  readonly stageId: string;
  readonly stageKind?: string;
  readonly durationMs: number;
  readonly artifactUri?: string;
  readonly artifactSha256?: string;
  readonly artifactMimeType?: string;
  readonly artifactBytes?: number;
  readonly costMillicents?: number;
  readonly providerId?: string;
  readonly rubricScore0to100?: number;
  readonly blockerCount?: number;
  readonly errorSignature?: string;
  readonly errorMessage?: string;
  /** The failure may not happen again: the run goes back on its queue while it has attempts left. */
  readonly retryable?: boolean;
  readonly intermediateEvicted?: boolean;
  readonly probedItems?: ReadonlyArray<MediaItemProbe>;
  readonly cleanupDir?: string;
}

export interface WorkerRuntimeConfig {
  readonly elevenLabsApiKey?: string;
  readonly media?: ReadonlyArray<MediaProvider>;
  readonly r2AccountId?: string;
  readonly r2Bucket?: string;
  readonly r2AccessKeyId?: string;
  readonly r2SecretAccessKey?: string;
  /** The control plane's artifacts folder, when this worker shares its disk: where files go without R2. */
  readonly artifactsRoot?: string;
  readonly remotionCacheDir: string;
  readonly scratchDir: string;
}

/** Where files are published; null unless every R2 setting is there. */
export const r2ConfigOf = (cfg: WorkerRuntimeConfig) =>
  cfg.r2AccountId && cfg.r2Bucket && cfg.r2AccessKeyId && cfg.r2SecretAccessKey
    ? { accountId: cfg.r2AccountId, bucket: cfg.r2Bucket, accessKeyId: cfg.r2AccessKeyId, secretAccessKey: cfg.r2SecretAccessKey }
    : null;

const MAX_TTS_CHARS = 2_000;

const hasFfmpeg = (): boolean => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 2000 });
    return true;
  } catch {
    return false;
  }
};

const runFfmpegAsync = (args: ReadonlyArray<string>, signal?: AbortSignal): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const child = execFile("ffmpeg", [...args], { timeout: 60_000, ...(signal ? { signal } : {}) }, (err) => {
      resume(Effect.succeed(!err));
    });
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ config: Schema.optional(Schema.Json), payload: Schema.optional(Schema.Json) })),
);
const isJsonObject = Schema.is(Schema.JsonObject);
const isManifestScalar = Schema.is(Schema.Union([Schema.String, Schema.Number, Schema.Boolean]));

/**
 * The fields a run renders with: its arm's config (the bandit treatment) overlaid by the run's
 * own payload, so an explicit per-run value wins. Only scalar values are render fields.
 */
export const parseManifestPayload = (manifestJson: string): Record<string, string | number | boolean | undefined> => {
  const merged: Record<string, string | number | boolean | undefined> = {};
  const manifest = decodeManifest(manifestJson);
  if (Option.isNone(manifest)) return merged;
  for (const source of [manifest.value.config, manifest.value.payload]) {
    if (!isJsonObject(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      if (isManifestScalar(value)) merged[key] = value;
    }
  }
  return merged;
};

/** A payload switch: JSON pushes send booleans, CSV pushes send every cell as a string. */
const payloadFlag = (value: string | number | boolean | undefined): boolean =>
  value === true || value === 1 || (typeof value === "string" && /^(true|1|yes)$/i.test(value.trim()));

/**
 * A thrown error inside a job (ENOSPC, EACCES from a bare fs call) fails that run with an
 * outcome the control plane records, instead of escaping as a defect that exits the worker.
 * Interruption is left alone.
 */
export const failRunOnDefect =
  (stageId: string) =>
  <A, R>(self: Effect.Effect<A, never, R>): Effect.Effect<A | ExecutionOutcome, never, R> =>
    self.pipe(
      Effect.catchDefect((defect) =>
        Effect.succeed<ExecutionOutcome>({
          ok: false,
          stageId,
          durationMs: 0,
          errorSignature: "worker_defect",
          errorMessage: (defect instanceof Error ? `${defect.name}: ${defect.message}` : String(defect)).slice(0, 500),
        }),
      ),
    );

type OutputKind = "carousel" | "video" | "json" | "markdown";

/**
 * What a run renders. An explicit outputType decides; only a run without one falls back to the
 * factory id ("slide" or "carousel", then "short", "video" or "clip").
 */
export const outputKind = (outputType: string | number | boolean | undefined, factoryId: string): OutputKind => {
  const explicit = typeof outputType === "string" ? outputType.trim() : "";
  if (explicit === "image/carousel" || explicit === "image/png") return "carousel";
  if (explicit === "video/mp4") return "video";
  if (explicit === "application/json") return "json";
  if (explicit !== "") return "markdown";
  if (factoryId.includes("slide") || factoryId.includes("carousel")) return "carousel";
  if (factoryId.includes("short") || factoryId.includes("video") || factoryId.includes("clip")) return "video";
  return "markdown";
};

/** Scratch folder for one attempt, so a stale attempt never shares files with its replacement. */
export const jobWorkDirName = (run: Pick<ClaimedRun, "id" | "attempts">): string =>
  `factorify-job-${run.id}-attempt-${run.attempts}`;

/**
 * R2 prefix for a run's outputs. Each attempt has its own prefix, so an attempt that lost
 * its lease cannot overwrite what the winning attempt published and hashed.
 */
const artifactKeyPrefix = (run: Pick<ClaimedRun, "id" | "attempts">): string =>
  `runs/${run.id}/attempt-${run.attempts}/`;

export const executeClaimedRun = (
  run: ClaimedRun,
  cfg: WorkerRuntimeConfig,
  opts?: {
    readonly signal?: AbortSignal;
    readonly deferWorkDirCleanup?: boolean;
    /** The limits the claim carried; every paid call is checked against them first. */
    readonly spendLimits?: ClaimSpendLimits;
  },
): Effect.Effect<ExecutionOutcome> =>
  Effect.gen(function* () {
    const t0 = Date.now();
    if (!isSafeRunId(run.id)) {
      return {
        ok: false,
        stageId: "intake",
        durationMs: Date.now() - t0,
        errorSignature: "invalid_run_id",
        errorMessage: "Rejected unsafe runId on worker",
      };
    }

    // Every artifact is published to R2. Check before any paid step (ElevenLabs) or local work:
    // without R2 the only copy of the output would sit in the job folder that is evicted.
    const r2 = r2ConfigOf(cfg);
    if (r2 === null) {
      return {
        ok: false,
        stageId: "intake",
        durationMs: Date.now() - t0,
        errorSignature: "r2_not_configured",
        errorMessage:
          "R2 is not fully configured (R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY), so the run cannot publish its artifact",
      };
    }

    const scratchRoot = resolve(cfg.scratchDir || tmpdir());
    const workDir = resolve(scratchRoot, jobWorkDirName(run));
    if (!workDir.startsWith(`${scratchRoot}${sep}`)) {
      return {
        ok: false,
        stageId: "intake",
        durationMs: Date.now() - t0,
        errorSignature: "path_escape_blocked",
        errorMessage: "Work directory escapes scratch root",
      };
    }

    const interDir = join(workDir, "intermediates");
    const setupOk = yield* Effect.try({
      try: () => {
        mkdirSync(interDir, { recursive: true });
        return true;
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));
    if (!setupOk) {
      return {
        ok: false,
        stageId: "intake",
        durationMs: Date.now() - t0,
        errorSignature: "scratch_mkdir_failed",
        errorMessage: "Failed to initialize job scratch directory",
      };
    }

    const parsedPayload = parseManifestPayload(run.manifest_json);
    const kind = outputKind(parsedPayload.outputType, run.factory_id);
    const isCarousel = kind === "carousel";
    const isVideo = kind === "video";
    const isJson = kind === "json";
    const narrationRequested = payloadFlag(parsedPayload.useElevenLabs);
    const elevenLabsApiKey = narrationRequested ? cfg.elevenLabsApiKey : undefined;

    let costMillicents = 0;
    let providerId = "local";
    // Spend already incurred (a paid TTS call) is reported on failure too, so it reaches the ledger.
    const incurred = () => (costMillicents > 0 ? { costMillicents, providerId } : {});
    const filename = isCarousel ? "slide-1.png" : isVideo ? "short.mp4" : isJson ? "output.json" : "output.md";
    const finalLocalPath = join(workDir, filename);
    const mimeType = isCarousel ? "image/png" : isVideo ? "video/mp4" : isJson ? "application/json" : "text/markdown";
    const extraOutputFiles: Array<{ readonly filename: string; readonly localPath: string; readonly mimeType: string }> = [];

    const cleanupEarlyFailure = () => {
      if (!opts?.deferWorkDirCleanup && existsSync(workDir)) {
        rmSync(workDir, { recursive: true, force: true });
      }
    };

    if ((isCarousel || isVideo) && !hasFfmpeg()) {
      cleanupEarlyFailure();
      return {
        ok: false,
        stageId: "render",
        stageKind: "render",
        durationMs: Date.now() - t0,
        errorSignature: "ffmpeg_unavailable",
        errorMessage: "ffmpeg is required to render image/carousel or video/mp4 outputs",
        ...(opts?.deferWorkDirCleanup ? { cleanupDir: workDir } : {}),
      };
    }

    if (isCarousel && hasFfmpeg()) {
      const requestedSlides = Number(parsedPayload.slideCount ?? 3);
      const slideCount = Number.isFinite(requestedSlides) ? Math.max(1, Math.min(8, Math.round(requestedSlides))) : 3;
      const palette = ["0x0f172a", "0x1e1b4b", "0x064e3b", "0x18181b", "0x172554", "0x1f2937", "0x1e293b", "0x0c4a6e"];
      for (const [i, color] of palette.slice(0, slideCount).entries()) {
        const sName = `slide-${i + 1}.png`;
        const sPath = join(workDir, sName);
        const okSlide = yield* runFfmpegAsync(
          ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=1080x1350:d=1`, "-frames:v", "1", sPath],
          opts?.signal,
        );
        if (!okSlide || !existsSync(sPath)) {
          cleanupEarlyFailure();
          return {
            ok: false,
            stageId: "render",
            stageKind: "render",
            durationMs: Date.now() - t0,
            errorSignature: "carousel_slide_render_failed",
            errorMessage: `Failed to render carousel slide ${i + 1}`,
            ...(opts?.deferWorkDirCleanup ? { cleanupDir: workDir } : {}),
          };
        }
        if (i > 0) {
          extraOutputFiles.push({ filename: sName, localPath: sPath, mimeType: "image/png" });
        }
      }
    } else if (isVideo && hasFfmpeg()) {
      const audioPath = join(interDir, "narration.mp3");
      let hasNarration = false;
      if (elevenLabsApiKey && !opts?.signal?.aborted) {
        const voiceId = String(parsedPayload.voiceId ?? "Xb7hH8MSUJpSbSDYk0k2");
        const scriptText = String(
          parsedPayload.script ??
            `Canary verification for ${run.title}. Everything is running cleanly on Factorify.`,
        ).slice(0, MAX_TTS_CHARS);
        const narrationMillicents = Math.max(800, Math.round(scriptText.length * 12));
        const refusal = paidCallRefusal(opts?.spendLimits, { providerId: "elevenlabs", estimatedMillicents: narrationMillicents });
        if (refusal !== undefined) {
          cleanupEarlyFailure();
          return {
            ok: false,
            stageId: "render",
            stageKind: "render",
            durationMs: Date.now() - t0,
            ...refusal,
            ...(opts?.deferWorkDirCleanup ? { cleanupDir: workDir } : {}),
          };
        }
        // "unknown": the request may have been served and billed, but no audio arrived (an abort, a
        // timeout or a lost body). Its cost is reported, so the run's cap sees it before a retry pays again.
        let answered = false;
        const narration = yield* Effect.tryPromise({
          try: () =>
            fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
              method: "POST",
              headers: {
                "xi-api-key": elevenLabsApiKey,
                "Content-Type": "application/json",
                Accept: "audio/mpeg",
              },
              body: JSON.stringify({ text: scriptText, model_id: "eleven_multilingual_v2" }),
              signal: opts?.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
            }).then((r) => {
              if (!r.ok) return "refused" as const;
              answered = true;
              return r.arrayBuffer().then((ab) => {
                writeFileSync(audioPath, Buffer.from(ab));
                return "saved" as const;
              });
            }),
          catch: (err) => err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"),
        }).pipe(Effect.catch((interrupted) => Effect.succeed(answered || interrupted ? ("unknown" as const) : ("refused" as const))));

        hasNarration = narration === "saved";
        if (narration !== "refused") {
          costMillicents = narrationMillicents;
          providerId = "elevenlabs";
        }
      }

      // Narration was asked for: never fall back to the placeholder tone and call it a success.
      if (narrationRequested && !hasNarration) {
        cleanupEarlyFailure();
        return {
          ok: false,
          stageId: "render",
          stageKind: "render",
          durationMs: Date.now() - t0,
          errorSignature: cfg.elevenLabsApiKey ? "tts_failed" : "tts_unconfigured",
          errorMessage: cfg.elevenLabsApiKey
            ? "ElevenLabs did not return narration audio"
            : "Narration was requested but ELEVENLABS_API_KEY is not configured on this worker",
          ...incurred(),
          ...(opts?.deferWorkDirCleanup ? { cleanupDir: workDir } : {}),
        };
      }

      if (hasNarration) {
        const stagedOk = yield* verifyStagedAssets(interDir, ["narration.mp3"]).pipe(
          Effect.map(() => true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!stagedOk) {
          cleanupEarlyFailure();
          return {
            ok: false,
            stageId: "render",
            stageKind: "render",
            durationMs: Date.now() - t0,
            errorSignature: "stage_assets_missing",
            ...incurred(),
            errorMessage: "Pre-render stageAssets verification failed for narration.mp3",
            ...(opts?.deferWorkDirCleanup ? { cleanupDir: workDir } : {}),
          };
        }
      }

      // The background lasts as long as the narration: a fixed 4 seconds with -shortest cut
      // every paid narration to its first 4 seconds.
      const narrationSeconds = hasNarration
        ? (yield* probeSingleMediaFile(audioPath, 0)).durationSeconds
        : undefined;
      const backgroundSeconds = narrationSeconds && narrationSeconds > 0 ? Math.ceil(narrationSeconds * 100) / 100 : 4;
      const rawVideoPath = join(interDir, "draft-board.mp4");
      const okRender = yield* runFfmpegAsync(
        [
          "-y",
          "-f", "lavfi",
          "-i", `color=c=0x0f172a:s=1080x1920:d=${backgroundSeconds}`,
          ...(hasNarration ? ["-i", audioPath] : ["-f", "lavfi", "-i", "sine=frequency=440:duration=4"]),
          "-c:v", "libx264",
          "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          "-shortest",
          rawVideoPath,
        ],
        opts?.signal,
      );

      if (!okRender || !existsSync(rawVideoPath)) {
        cleanupEarlyFailure();
        return {
          ok: false,
          stageId: "render",
          stageKind: "render",
          durationMs: Date.now() - t0,
          errorSignature: "ffmpeg_render_failed",
          ...incurred(),
          errorMessage: "FFmpeg render failed or aborted on worker",
          ...(opts?.deferWorkDirCleanup ? { cleanupDir: workDir } : {}),
        };
      }
      copyFileSync(rawVideoPath, finalLocalPath);
    } else if (isJson) {
      const doc = JSON.stringify(
        {
          runId: run.id,
          factoryId: run.factory_id,
          armId: run.arm_id,
          title: run.title,
          generatedAt: new Date().toISOString(),
          payload: parsedPayload,
          items: [
            { q: `Practice check for ${run.title}`, answer: "Verified", difficulty: "standard" },
          ],
        },
        null,
        2,
      );
      writeFileSync(join(interDir, "draft.json"), doc);
      writeFileSync(finalLocalPath, doc);
    } else {
      const md = `# ${run.title}\n\nGenerated by Factorify Studio Worker.\n\n- Run ID: ${run.id}\n- Factory: ${run.factory_id}\n- Arm: ${run.arm_id}\n`;
      writeFileSync(join(interDir, "draft.md"), md);
      writeFileSync(finalLocalPath, md);
    }

    const allOutputPaths = [finalLocalPath, ...extraOutputFiles.map((f) => f.localPath)];
    const probedItems = yield* probeMediaItems(allOutputPaths);
    const finalBuf = readFileSync(finalLocalPath);
    const sha256 = sha256Hex(finalBuf);
    const storageKey = `${artifactKeyPrefix(run)}${filename}`;
    const uploaded = yield* putR2Buffer({
      cfg: r2,
      key: storageKey,
      body: finalBuf,
      contentType: mimeType,
    }).pipe(
      Effect.map((res) => ({ ok: true as const, uri: res.uri })),
      Effect.catch(() => Effect.succeed({ ok: false as const, uri: "" })),
    );

    if (!uploaded.ok) {
      return {
        ok: false,
        stageId: "publish",
        stageKind: "publish",
        durationMs: Date.now() - t0,
        errorSignature: "r2_backup_failed",
        ...incurred(),
        errorMessage: "R2 upload failed; preserved local intermediates for recovery",
        intermediateEvicted: false,
      };
    }

    // Upload sibling multi-output carousel slides; fail & preserve local scratch if ANY slide upload fails
    for (const extra of extraOutputFiles) {
      const extraBuf = readFileSync(extra.localPath);
      const siblingOk = yield* putR2Buffer({
        cfg: r2,
        key: `${artifactKeyPrefix(run)}${extra.filename}`,
        body: extraBuf,
        contentType: extra.mimeType,
      }).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!siblingOk) {
        return {
          ok: false,
          stageId: "publish",
          stageKind: "publish",
          durationMs: Date.now() - t0,
          errorSignature: "r2_sibling_backup_failed",
          ...incurred(),
          errorMessage: `R2 upload failed for sibling artifact ${extra.filename}; preserved local scratch`,
          intermediateEvicted: false,
        };
      }
    }
    const finalUri = uploaded.uri;
    if (existsSync(interDir)) rmSync(interDir, { recursive: true, force: true });
    if (!opts?.deferWorkDirCleanup && existsSync(workDir)) {
      rmSync(workDir, { recursive: true, force: true });
    }

    return {
      ok: true,
      stageId: "publish",
      stageKind: "publish",
      durationMs: Date.now() - t0,
      artifactUri: finalUri,
      artifactSha256: sha256,
      artifactMimeType: mimeType,
      artifactBytes: finalBuf.byteLength,
      costMillicents,
      providerId,
      // No evaluator runs here: leave the score unset rather than reporting a made-up one.
      intermediateEvicted: true,
      probedItems,
      ...(opts?.deferWorkDirCleanup ? { cleanupDir: workDir } : {}),
    };
  });
