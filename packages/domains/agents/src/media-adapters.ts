import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import {
  type AiSpendCapConfig,
  checkAiSpendPreflight,
} from "@tx-agent-kit/spend";
import {
  AudioGenerationPort,
  ImageGenerationPort,
  type MediaArtifact,
  MediaGenerationError,
  MusicGenerationPort,
  VideoGenerationPort,
} from "./media-ports";

export interface ElevenLabsAdapterConfig {
  readonly apiKey: string;
  readonly outputDir: string;
  readonly spendCaps: AiSpendCapConfig;
  readonly currentSpend: () => {
    readonly runMillicents: number;
    readonly queueMillicents: number;
    readonly dailyUtcMillicents: number;
  };
  readonly fetchImpl?: typeof fetch;
}

/**
 * Live AudioGenerationPort adapter for ElevenLabs TTS with native request stitching
 * (`previous_request_ids`, `previous_text`, `next_text`) and hard Spend preflight caps.
 */
export const makeElevenLabsAudioLayer = (
  cfg: ElevenLabsAdapterConfig,
): Layer.Layer<AudioGenerationPort> =>
  Layer.succeed(AudioGenerationPort, {
    generate: (input) =>
      Effect.gen(function* () {
        const estimatedMillicents = Math.max(500, Math.round(input.text.length * 12));
        const spent = cfg.currentSpend();
        const check = checkAiSpendPreflight(cfg.spendCaps, {
          providerId: "elevenlabs",
          costKind: "billed",
          estimatedMillicents,
          runSpentMillicents: spent.runMillicents,
          queueSpentMillicents: spent.queueMillicents,
          dailyUtcSpentMillicents: spent.dailyUtcMillicents,
        });
        if (!check.allowed) {
          return yield* new MediaGenerationError({
            modality: "audio",
            provider: "elevenlabs",
            message: check.reason ?? "Spend cap blocked ElevenLabs request",
            retryable: false,
          });
        }

        const payload: Record<string, string | number | ReadonlyArray<string>> = {
          text: input.text,
          model_id: input.modelId ?? "eleven_v3",
        };
        if (input.previousRequestIds && input.previousRequestIds.length > 0) {
          payload.previous_request_ids = input.previousRequestIds.slice(-3);
        }
        if (input.previousText) payload.previous_text = input.previousText;
        if (input.nextText) payload.next_text = input.nextText;

        const doFetch = cfg.fetchImpl ?? fetch;
        const resp = yield* Effect.tryPromise({
          try: () =>
            doFetch(
              `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(input.voiceId)}`,
              {
                method: "POST",
                headers: {
                  "xi-api-key": cfg.apiKey,
                  "Content-Type": "application/json",
                  Accept: "audio/mpeg",
                },
                body: JSON.stringify(payload),
              },
            ).then((r) =>
              r.arrayBuffer().then((buf) => ({
                ok: r.ok,
                status: r.status,
                requestId: r.headers.get("request-id") ?? undefined,
                bytes: Buffer.from(buf),
              })),
            ),
          catch: (err) =>
            new MediaGenerationError({
              modality: "audio",
              provider: "elevenlabs",
              message: err instanceof Error ? err.message : String(err),
              retryable: true,
            }),
        });

        if (!resp.ok) {
          return yield* new MediaGenerationError({
            modality: "audio",
            provider: "elevenlabs",
            message: `ElevenLabs returned HTTP ${resp.status}`,
            retryable: resp.status === 429 || resp.status >= 500,
          });
        }

        const sha256 = createHash("sha256").update(resp.bytes).digest("hex");
        mkdirSync(cfg.outputDir, { recursive: true });
        const outPath = join(cfg.outputDir, `tts-${sha256.slice(0, 12)}.mp3`);
        writeFileSync(outPath, resp.bytes);

        const artifact: MediaArtifact = {
          uri: `file://${outPath}`,
          mimeType: "audio/mpeg",
          sha256,
          provider: "elevenlabs",
          model: input.modelId ?? "eleven_v3",
          costMillicents: estimatedMillicents,
          ...(resp.requestId ? { requestId: resp.requestId } : {}),
        };
        return artifact;
      }),
  });

/** Pluggable local/HTTP media layers for local Video (LTX-2.3), Image, and Music generation. */
export const makeLocalMediaStubLayers = (outputDir: string) =>
  Layer.mergeAll(
    Layer.succeed(VideoGenerationPort, {
      generate: (input) =>
        Effect.succeed({
          uri: `file://${join(outputDir, `vid-${input.seed ?? 1}.mp4`)}`,
          mimeType: "video/mp4",
          sha256: createHash("sha256").update(input.prompt).digest("hex"),
          durationSec: input.durationSec,
          provider: "local-ltx23-mlx-a2v",
          model: "ltx-2.3-22b",
          costMillicents: 0,
        }),
    }),
    Layer.succeed(ImageGenerationPort, {
      generate: (input) =>
        Effect.succeed({
          uri: `file://${join(outputDir, `img-${input.seed ?? 1}.png`)}`,
          mimeType: "image/png",
          sha256: createHash("sha256").update(input.prompt).digest("hex"),
          width: input.width ?? 1080,
          height: input.height ?? 1920,
          provider: "local-image",
          model: "default",
          costMillicents: 0,
        }),
    }),
    Layer.succeed(MusicGenerationPort, {
      generate: (input) =>
        Effect.succeed({
          uri: `file://${join(outputDir, "music-bed.mp3")}`,
          mimeType: "audio/mpeg",
          sha256: createHash("sha256").update(input.prompt).digest("hex"),
          durationSec: input.durationSec,
          provider: "local-music",
          model: "default",
          costMillicents: 0,
        }),
    }),
  );
