import { describe, expect, it } from "vitest";
import { Effect, Layer, Stream } from "effect";
import {
  AudioGenerationPort,
  ImageGenerationPort,
  MediaToolkit,
  MediaToolkitLive,
  MusicGenerationPort,
  VideoGenerationPort,
} from "./media-ports";

describe("Media Generation Ports & effect/ai MediaToolkit", () => {
  it("wires Image, Video, Audio, and Music ports into effect/ai Toolkit handlers", async () => {
    const stubLayers = Layer.mergeAll(
      Layer.succeed(ImageGenerationPort, {
        generate: (input) =>
          Effect.succeed({
            uri: `r2://factorify-artifacts/img/${input.seed ?? 1}.png`,
            mimeType: "image/png",
            sha256: "img-sha",
            width: 1080,
            height: 1920,
            provider: "nano-banana",
            model: "gemini-image",
            costMillicents: 0,
          }),
      }),
      Layer.succeed(VideoGenerationPort, {
        generate: (input) =>
          Effect.succeed({
            uri: "r2://factorify-artifacts/vid/clip.mp4",
            mimeType: "video/mp4",
            sha256: "vid-sha",
            durationSec: input.durationSec,
            provider: "local-ltx23-mlx-a2v",
            model: "ltx-2.3-22b",
            costMillicents: 0,
          }),
      }),
      Layer.succeed(AudioGenerationPort, {
        generate: (input) =>
          Effect.succeed({
            uri: "r2://factorify-artifacts/aud/beat-1.mp3",
            mimeType: "audio/mpeg",
            sha256: "aud-sha",
            provider: "elevenlabs",
            model: input.modelId ?? "eleven_v3",
            costMillicents: 1800,
            requestId: "req-101",
          }),
      }),
      Layer.succeed(MusicGenerationPort, {
        generate: (input) =>
          Effect.succeed({
            uri: "r2://factorify-artifacts/mus/bed.mp3",
            mimeType: "audio/mpeg",
            sha256: "mus-sha",
            durationSec: input.durationSec,
            provider: "local-musicgen",
            model: "musicgen-medium",
            costMillicents: 0,
          }),
      }),
    );

    const toolkitLayer = MediaToolkitLive.pipe(Layer.provide(stubLayers));

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const kit = yield* MediaToolkit;
        const runTool = <A, E, R>(eff: Effect.Effect<Stream.Stream<A, E, R>, E, R>) => eff.pipe(Effect.flatMap(Stream.runHead), Effect.flatMap(Effect.fromOption));
        const img = yield* runTool(kit.handle("generate_image", { prompt: "Clean maths diagram" }));
        const vid = yield* runTool(kit.handle("generate_video", { prompt: "Presenter intro", durationSec: 4.5 }));
        const aud = yield* runTool(kit.handle("generate_audio", {
          text: "Look at the mirror line.",
          voiceId: "Nadia",
          previousRequestIds: ["req-100"],
        }));
        const mus = yield* runTool(kit.handle("generate_music", { prompt: "Soft marimba loop", durationSec: 30 }));
        const isArtifact = (r: { readonly isFailure: boolean; readonly result: object }): r is { readonly isFailure: false; readonly result: { readonly uri: string; readonly provider: string; readonly requestId?: string; readonly durationSec?: number } } => !r.isFailure && "uri" in r.result;
        if (!isArtifact(img) || !isArtifact(vid) || !isArtifact(aud) || !isArtifact(mus)) {
          return { tools: [], imgUri: "", vidProvider: "", audRequestId: "", musDuration: 0 };
        }
        return {
          tools: Object.keys(kit.tools).sort(),
          imgUri: img.result.uri,
          vidProvider: vid.result.provider,
          audRequestId: aud.result.requestId,
          musDuration: mus.result.durationSec,
        };
      }).pipe(Effect.provide(toolkitLayer)),
    );

    expect(out.tools).toEqual([
      "generate_audio",
      "generate_image",
      "generate_music",
      "generate_video",
    ]);
    expect(out.imgUri).toContain("r2://factorify-artifacts");
    expect(out.vidProvider).toBe("local-ltx23-mlx-a2v");
    expect(out.audRequestId).toBe("req-101");
    expect(out.musDuration).toBe(30);
  });
});
