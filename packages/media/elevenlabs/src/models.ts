/**
 * ElevenLabs' models, as its docs and API reference describe them (elevenlabs.io/docs, read December 2026).
 * Prices are those of elevenlabs.io/pricing/api; the API reports the real cost of speech and sound effects.
 */
import { type AnyMediaModel, defineModel, type MediaModelFacts, type ModelRequest } from "@tx-agent-kit/media-core";
import { Schema } from "effect";

export const ELEVENLABS = "elevenlabs";

const Share = Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 })));
const Text = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));
const Mp3 = Schema.Literals(["mp3_22050_32", "mp3_24000_48", "mp3_44100_32", "mp3_44100_64", "mp3_44100_96", "mp3_44100_128", "mp3_44100_192"]);
const Wav = Schema.Literals(["wav_8000", "wav_16000", "wav_22050", "wav_24000", "wav_32000", "wav_44100", "wav_48000"]);

const voice = {
  voiceId: Text,
  stability: Schema.optionalKey(Share),
  similarity: Schema.optionalKey(Share),
  /** The highest rates need a paid plan. mp3_44100_128 by default. */
  outputFormat: Schema.optionalKey(Schema.Union([Mp3, Wav])),
};
const language = {
  /** ISO 639-1. */
  languageCode: Schema.optionalKey(Text),
};
/** What is said around this text, so that the voice carries on. Earlier requests go in `continueFrom`. */
const around = {
  previousText: Schema.optionalKey(Text),
  nextText: Schema.optionalKey(Text),
  /** Requests that follow this one, for making a piece in the middle again. */
  nextRequestIds: Schema.optionalKey(Schema.Array(Text).pipe(Schema.check(Schema.isMaxLength(3)))),
};
const delivery = {
  style: Schema.optionalKey(Share),
  speed: Schema.optionalKey(Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 0.7, maximum: 1.2 })))),
  speakerBoost: Schema.optionalKey(Schema.Boolean),
};

/** Every setting some speech model has; each model's own schema decides which it takes. */
export interface SpeechOptions {
  readonly voiceId: string;
  readonly stability?: number;
  readonly similarity?: number;
  readonly outputFormat?: typeof Mp3.Type | typeof Wav.Type;
  readonly languageCode?: string;
  readonly cloneStrength?: number;
  readonly style?: number;
  readonly speed?: number;
  readonly speakerBoost?: boolean;
  readonly previousText?: string;
  readonly nextText?: string;
  readonly nextRequestIds?: ReadonlyArray<string>;
}

const family = (): ReadonlyArray<AnyMediaModel> => elevenLabsModels;

const speech = <O extends SpeechOptions, I>(
  model: { readonly id: string; readonly maxChars: number; readonly millicentsPerChar: number; readonly options: Schema.Codec<O, I> } & Pick<
    MediaModelFacts<"audio">,
    "continues"
  >,
) => {
  const { id, maxChars, millicentsPerChar, options, continues } = model;
  return defineModel({
    provider: ELEVENLABS,
    id,
    kind: "audio",
    prompt: { required: true, maxChars },
    seed: { max: 4_294_967_295 },
    ...(continues ? { continues } : {}),
    options,
    // The API ignores the text when ids are given.
    refuse: ({ continueFrom, options: { previousText, nextText, nextRequestIds = [] } }: ModelRequest<O>) =>
      previousText !== undefined && continueFrom.length > 0
        ? "it uses either previousText or continueFrom, not both"
        : nextText !== undefined && nextRequestIds.length > 0
          ? "it uses either nextText or nextRequestIds, not both"
          : undefined,
    estimateMillicents: ({ prompt = "" }) => prompt.length * millicentsPerChar,
    family,
  });
};

const STITCHES = { maxIds: 3 };

/** The most expressive voices. The pricing page gives a lower limit of 10,000 characters than the models page. */
export const elevenV4 = speech({
  id: "eleven_v4",
  maxChars: 100_000,
  millicentsPerChar: 8,
  continues: STITCHES,
  options: Schema.Struct({
    ...voice,
    ...language,
    ...around,
    /** How closely to follow the recordings of a professional voice clone. */
    cloneStrength: Schema.optionalKey(Share),
  }),
});
/** Takes audio tags, but cannot carry on from earlier requests. */
export const elevenV3 = speech({ id: "eleven_v3", maxChars: 5000, millicentsPerChar: 8, options: Schema.Struct({ ...voice, ...language }) });
export const elevenMultilingualV2 = speech({
  id: "eleven_multilingual_v2",
  maxChars: 10_000,
  millicentsPerChar: 8,
  continues: STITCHES,
  options: Schema.Struct({ ...voice, ...around, ...delivery }),
});
const flash = Schema.Struct({ ...voice, ...language, ...around, ...delivery });
export const elevenFlashV25 = speech({ id: "eleven_flash_v2_5", maxChars: 40_000, millicentsPerChar: 4, continues: STITCHES, options: flash });
/** English only. */
export const elevenFlashV2 = speech({ id: "eleven_flash_v2", maxChars: 30_000, millicentsPerChar: 4, continues: STITCHES, options: flash });

export const SOUND_SECONDS = { min: 0.5, max: 30 };
const SOUND_MILLICENTS_PER_SECOND = 200;
export const soundOptions = Schema.Struct({
  loop: Schema.optionalKey(Schema.Boolean),
  /** How closely to follow the prompt; 0.3 by default. */
  promptInfluence: Schema.optionalKey(Share),
  outputFormat: Schema.optionalKey(Schema.Union([Mp3, Schema.Literal("wav_48000")])),
});
/** Sound effects. Without a duration the model picks one. */
export const elevenSoundV3 = defineModel({
  provider: ELEVENLABS,
  id: "eleven_text_to_sound_v3",
  kind: "audio",
  prompt: { required: true },
  duration: { seconds: SOUND_SECONDS },
  options: soundOptions,
  refuse: ({ options: { loop, outputFormat } }) => (loop && outputFormat === "wav_48000" ? "it makes a loop as mp3 only" : undefined),
  estimateMillicents: ({ durationSec = SOUND_SECONDS.max }) => durationSec * SOUND_MILLICENTS_PER_SECOND,
  family,
});

export const MUSIC_MILLICENTS_PER_SECOND = 250;
export const musicOptions = Schema.Struct({
  /** No singing. */
  instrumental: Schema.optionalKey(Schema.Boolean),
  outputFormat: Schema.optionalKey(Mp3),
});
const music = (id: string) =>
  defineModel({
    provider: ELEVENLABS,
    id,
    kind: "audio",
    prompt: { required: true, maxChars: 4100 },
    // The API does not say what a song cost, so its length must be known.
    duration: { seconds: { min: 3, max: 600 }, required: true },
    options: musicOptions,
    estimateMillicents: ({ durationSec = 0 }) => durationSec * MUSIC_MILLICENTS_PER_SECOND,
    family,
  });
export const elevenMusicV25 = music("music_v2_5");
export const elevenMusicV2 = music("music_v2");

export const speechModels = [elevenV4, elevenV3, elevenMultilingualV2, elevenFlashV25, elevenFlashV2];
export const elevenLabsModels: ReadonlyArray<AnyMediaModel> = [...speechModels, elevenSoundV3, elevenMusicV25, elevenMusicV2];
