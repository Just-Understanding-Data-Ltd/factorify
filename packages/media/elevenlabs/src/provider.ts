/** Speech, sound effects and music from the ElevenLabs API. Each request is answered with the sound itself. */
import {
  callProvider,
  type MediaJob,
  type MediaOutput,
  type MediaProvider,
  MediaProviderError,
  type SendRequest,
} from "@tx-agent-kit/media-core";
import { Effect, type Redacted, Schema } from "effect";
import {
  ELEVENLABS,
  elevenFlashV2,
  elevenFlashV25,
  elevenLabsModels,
  elevenMusicV2,
  elevenMusicV25,
  elevenSoundV3,
  musicOptions,
  soundOptions,
} from "./models";

export interface ElevenLabsOptions {
  readonly apiKey: Redacted.Redacted;
  /** `fetch`, unless a test answers instead. */
  readonly send?: SendRequest;
}

const API = "https://api.elevenlabs.io/v1";
const DEFAULT_FORMAT = "mp3_44100_128";

/** All the settings of the speech models. The model's own schema has refused those it does not take. */
const speechOptions = Schema.Struct({
  voiceId: Schema.String,
  stability: Schema.optionalKey(Schema.Number),
  similarity: Schema.optionalKey(Schema.Number),
  outputFormat: Schema.optionalKey(Schema.String),
  languageCode: Schema.optionalKey(Schema.String),
  cloneStrength: Schema.optionalKey(Schema.Number),
  style: Schema.optionalKey(Schema.Number),
  speed: Schema.optionalKey(Schema.Number),
  speakerBoost: Schema.optionalKey(Schema.Boolean),
  previousText: Schema.optionalKey(Schema.String),
  nextText: Schema.optionalKey(Schema.String),
  nextRequestIds: Schema.optionalKey(Schema.Array(Schema.String)),
});

/** Leaves out what was not given: the API then uses the voice's own setting. */
const given = (fields: Readonly<Record<string, Schema.Json | undefined>>): Schema.JsonObject =>
  Object.fromEntries(Object.entries(fields).flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const])));

const readOptions = <A, I>(schema: Schema.Codec<A, I>, { request }: MediaJob): Effect.Effect<A, MediaProviderError> =>
  Effect.mapError(
    Schema.decodeEffect(Schema.toCodecJson(schema))(request.options ?? {}),
    ({ message }) => new MediaProviderError({ signature: `${ELEVENLABS}_options`, message, retryable: false, charged: "no" }),
  );

interface Call {
  readonly path: string;
  readonly format: string | undefined;
  readonly body: Schema.JsonObject;
  /** What was used, in millicents, from the `character-cost` header; absent when the API does not say. */
  readonly cost?: (characterCost: number) => number;
  readonly requestIdHeader: string;
}

const speechCall = (job: MediaJob): Effect.Effect<Call, MediaProviderError> =>
  Effect.map(readOptions(speechOptions, job), (options): Call => {
    const { modelId, request } = job;
    const settings = given({
      stability: options.stability,
      similarity_boost: options.similarity,
      clone_strength: options.cloneStrength,
      style: options.style,
      speed: options.speed,
      use_speaker_boost: options.speakerBoost,
    });
    const isFlash = modelId === elevenFlashV25.id || modelId === elevenFlashV2.id;
    return {
      path: `text-to-speech/${encodeURIComponent(options.voiceId)}`,
      format: options.outputFormat,
      body: given({
        text: request.prompt,
        model_id: modelId,
        language_code: options.languageCode,
        voice_settings: Object.keys(settings).length > 0 ? settings : undefined,
        seed: request.seed,
        previous_text: options.previousText,
        next_text: options.nextText,
        previous_request_ids: request.continueFrom.length > 0 ? request.continueFrom : undefined,
        next_request_ids: options.nextRequestIds,
      }),
      // Flash costs half as much a character. The docs do not say whether the header has halved it already.
      cost: (characters) => (isFlash ? Math.max(characters, request.prompt?.length ?? 0) * 4 : characters * 8),
      requestIdHeader: "request-id",
    };
  });

const soundCall = (job: MediaJob): Effect.Effect<Call, MediaProviderError> =>
  Effect.map(readOptions(soundOptions, job), ({ loop, promptInfluence, outputFormat }): Call => ({
    path: "sound-generation",
    format: outputFormat,
    body: given({ text: job.request.prompt, model_id: job.modelId, duration_seconds: job.request.durationSec, loop, prompt_influence: promptInfluence }),
    // 40 credits, or 200 millicents, a second.
    cost: (credits) => credits * 5,
    requestIdHeader: "request-id",
  }));

const musicCall = (job: MediaJob): Effect.Effect<Call, MediaProviderError> =>
  Effect.map(readOptions(musicOptions, job), ({ instrumental, outputFormat }): Call => {
    const { prompt, durationSec } = job.request;
    return {
      path: "music",
      format: outputFormat,
      body: given({
        prompt,
        model_id: job.modelId,
        music_length_ms: durationSec === undefined ? undefined : Math.round(durationSec * 1000),
        force_instrumental: instrumental,
      }),
      requestIdHeader: "song-id",
    };
  });

const callFor = (job: MediaJob): Effect.Effect<Call, MediaProviderError> => {
  switch (job.modelId) {
    case elevenSoundV3.id:
      return soundCall(job);
    case elevenMusicV25.id:
    case elevenMusicV2.id:
      return musicCall(job);
    default:
      return speechCall(job);
  }
};

export const elevenLabs = ({ apiKey, send }: ElevenLabsOptions): MediaProvider => ({
  id: ELEVENLABS,
  models: elevenLabsModels,
  answers: "at-once",
  generate: (job) =>
    Effect.gen(function* () {
      const { path, format = DEFAULT_FORMAT, body, cost, requestIdHeader } = yield* callFor(job);
      const { headers, bytes } = yield* callProvider({
        provider: ELEVENLABS,
        url: `${API}/${path}?output_format=${format}`,
        json: body,
        secret: { header: "xi-api-key", value: apiKey },
        spends: true,
        send,
      });
      const requestId = headers.get(requestIdHeader);
      const used = Number(headers.get("character-cost") || Number.NaN);
      const output: MediaOutput = {
        content: { bytes },
        mimeType: format.startsWith("wav_") ? "audio/wav" : "audio/mpeg",
        ...(requestId ? { requestId } : {}),
        ...(cost && Number.isFinite(used) ? { costMillicents: cost(used) } : {}),
      };
      return output;
    }),
});
