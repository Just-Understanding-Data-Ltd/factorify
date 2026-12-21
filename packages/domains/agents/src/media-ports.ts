import { Context, Effect, Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";

export const MediaArtifactSchema = Schema.Struct({
  uri: Schema.String,
  mimeType: Schema.String,
  sha256: Schema.String,
  durationSec: Schema.optional(Schema.Number),
  width: Schema.optional(Schema.Number),
  height: Schema.optional(Schema.Number),
  provider: Schema.String,
  model: Schema.String,
  costMillicents: Schema.Number,
  requestId: Schema.optional(Schema.String),
});
export type MediaArtifact = typeof MediaArtifactSchema.Type;

export class MediaGenerationError extends Schema.TaggedError<MediaGenerationError>()(
  "MediaGenerationError",
  {
    modality: Schema.Literals(["image", "video", "audio", "music"]),
    provider: Schema.String,
    message: Schema.String,
    retryable: Schema.Boolean,
  },
) {}

export const ImageGenParams = Schema.Struct({
  prompt: Schema.String,
  width: Schema.optional(Schema.Number),
  height: Schema.optional(Schema.Number),
  aspectRatio: Schema.optional(Schema.String),
  style: Schema.optional(Schema.String),
  referenceImageUri: Schema.optional(Schema.String),
  seed: Schema.optional(Schema.Number),
});
export type ImageGenInput = typeof ImageGenParams.Type;

export const VideoGenParams = Schema.Struct({
  prompt: Schema.String,
  durationSec: Schema.Number,
  aspectRatio: Schema.optional(Schema.String),
  firstFrameUri: Schema.optional(Schema.String),
  lastFrameUri: Schema.optional(Schema.String),
  audioUri: Schema.optional(Schema.String),
  seed: Schema.optional(Schema.Number),
});
export type VideoGenInput = typeof VideoGenParams.Type;

export const AudioGenParams = Schema.Struct({
  text: Schema.String,
  voiceId: Schema.String,
  modelId: Schema.optional(Schema.String),
  previousRequestIds: Schema.optional(Schema.Array(Schema.String)),
  previousText: Schema.optional(Schema.String),
  nextText: Schema.optional(Schema.String),
  speed: Schema.optional(Schema.Number),
});
export type AudioGenInput = typeof AudioGenParams.Type;

export const MusicGenParams = Schema.Struct({
  prompt: Schema.String,
  durationSec: Schema.Number,
  instrumental: Schema.optional(Schema.Boolean),
  bpm: Schema.optional(Schema.Number),
  mood: Schema.optional(Schema.String),
});
export type MusicGenInput = typeof MusicGenParams.Type;

export class ImageGenerationPort extends Context.Service<
  ImageGenerationPort,
  { readonly generate: (input: ImageGenInput) => Effect.Effect<MediaArtifact, MediaGenerationError> }
>()("@tx-agent-kit/agents/media-ports/ImageGenerationPort") {}

export class VideoGenerationPort extends Context.Service<
  VideoGenerationPort,
  { readonly generate: (input: VideoGenInput) => Effect.Effect<MediaArtifact, MediaGenerationError> }
>()("@tx-agent-kit/agents/media-ports/VideoGenerationPort") {}

export class AudioGenerationPort extends Context.Service<
  AudioGenerationPort,
  { readonly generate: (input: AudioGenInput) => Effect.Effect<MediaArtifact, MediaGenerationError> }
>()("@tx-agent-kit/agents/media-ports/AudioGenerationPort") {}

export class MusicGenerationPort extends Context.Service<
  MusicGenerationPort,
  { readonly generate: (input: MusicGenInput) => Effect.Effect<MediaArtifact, MediaGenerationError> }
>()("@tx-agent-kit/agents/media-ports/MusicGenerationPort") {}

export const GenerateImageTool = Tool.make("generate_image", {
  description: "Generate a still image via the active ImageGenerationPort adapter.",
  parameters: ImageGenParams,
  success: MediaArtifactSchema,
  failure: MediaGenerationError,
});

export const GenerateVideoTool = Tool.make("generate_video", {
  description: "Generate a video or lip-sync clip via the active VideoGenerationPort adapter.",
  parameters: VideoGenParams,
  success: MediaArtifactSchema,
  failure: MediaGenerationError,
});

export const GenerateAudioTool = Tool.make("generate_audio", {
  description: "Generate speech or sound-effect audio via the active AudioGenerationPort adapter.",
  parameters: AudioGenParams,
  success: MediaArtifactSchema,
  failure: MediaGenerationError,
});

export const GenerateMusicTool = Tool.make("generate_music", {
  description: "Generate background music track via the active MusicGenerationPort adapter.",
  parameters: MusicGenParams,
  success: MediaArtifactSchema,
  failure: MediaGenerationError,
});

export const MediaToolkit = Toolkit.make(
  GenerateImageTool,
  GenerateVideoTool,
  GenerateAudioTool,
  GenerateMusicTool,
);

export const MediaToolkitLive = MediaToolkit.toLayer(
  Effect.gen(function* () {
    const image = yield* ImageGenerationPort;
    const video = yield* VideoGenerationPort;
    const audio = yield* AudioGenerationPort;
    const music = yield* MusicGenerationPort;
    return MediaToolkit.of({
      generate_image: (params) => image.generate(params),
      generate_video: (params) => video.generate(params),
      generate_audio: (params) => audio.generate(params),
      generate_music: (params) => music.generate(params),
    });
  }),
);
