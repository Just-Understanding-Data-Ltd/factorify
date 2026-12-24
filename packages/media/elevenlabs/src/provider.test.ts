import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { type MediaAsk, mediaRequest, type SendRequest } from "@factorify/media-core";
import { makeMedia } from "@factorify/media-core/node";
import { apiThat, mediaProviderContract, testSite } from "@factorify/media-core/testing";
import { Effect, Redacted, Schema } from "effect";
import { afterAll } from "vitest";
import {
  elevenFlashV2,
  elevenFlashV25,
  elevenLabs,
  elevenMultilingualV2,
  elevenMusicV2,
  elevenMusicV25,
  elevenSoundV3,
  elevenV3,
  elevenV4,
} from "./index";

const KEY = "sk_test_never_told";
const voice = { voiceId: "voice-1" };
const folder = mkdtempSync(join(tmpdir(), "elevenlabs-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const answer = (headers: Record<string, string> = {}): SendRequest => () =>
  Promise.resolve(new Response("ID3 sound", { headers: { "request-id": "req-9", "character-cost": "12", ...headers } }));

const ask = <O>(request: MediaAsk<"audio", O>) => Effect.runSync(mediaRequest(request));
const refused = <O>(request: MediaAsk<"audio", O>) => Effect.runSync(Effect.flip(mediaRequest(request)));

mediaProviderContract("ElevenLabs", {
  provider: (behaviour) => elevenLabs({ apiKey: Redacted.make(KEY), send: apiThat(behaviour, KEY, answer()) }),
  secret: KEY,
  requests: [
    ...[elevenV4, elevenV3, elevenMultilingualV2, elevenFlashV25, elevenFlashV2].map((model) =>
      ask({ kind: "audio", model, prompt: "Hello there", options: voice }),
    ),
    ask({ kind: "audio", model: elevenSoundV3, prompt: "Waves", durationSec: 5 }),
    ...[elevenMusicV25, elevenMusicV2].map((model) => ask({ kind: "audio", model, prompt: "A slow waltz", durationSec: 30 })),
  ],
});

const Sent = Schema.fromJsonString(Schema.JsonObject);

/** Make a request against an API that answers, and say what was sent. */
const sentFor = <O>(request: MediaAsk<"audio", O>, headers?: Record<string, string>) => Effect.gen(function* () {
  const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const send: SendRequest = (url, init) => {
    calls.push({ url, init });
    return answer(headers)(url, init);
  };
  const provider = elevenLabs({ apiKey: Redacted.make(KEY), send });
  const made = yield* makeMedia(testSite({ providers: [provider], folder }))(ask(request));
  expect(calls).toHaveLength(1);
  const { url = "", init = {} } = calls[0] ?? {};
  return { made, url, headers: init.headers, body: yield* Schema.decodeEffect(Sent)(String(init.body)) };
});

describe("speech", () => {
  it.effect("carries on from earlier requests and sends every setting that was given", () => Effect.gen(function* () {
    const { made, url, headers, body } = yield* sentFor({
      kind: "audio",
      model: elevenMultilingualV2,
      prompt: "And so it ends",
      continueFrom: ["req-1", "req-2", "req-3"],
      seed: 4,
      options: { ...voice, stability: 0.4, similarity: 0.8, style: 0.1, speed: 1.1, speakerBoost: false, nextText: "Goodbye", outputFormat: "mp3_44100_192" },
    });
    expect(url).toBe("https://api.elevenlabs.io/v1/text-to-speech/voice-1?output_format=mp3_44100_192");
    expect(headers).toMatchObject({ "xi-api-key": KEY });
    expect(body).toEqual({
      text: "And so it ends",
      model_id: "eleven_multilingual_v2",
      voice_settings: { stability: 0.4, similarity_boost: 0.8, style: 0.1, speed: 1.1, use_speaker_boost: false },
      seed: 4,
      next_text: "Goodbye",
      previous_request_ids: ["req-1", "req-2", "req-3"],
    });
    // The API said 12 characters.
    expect(made).toMatchObject({ requestId: "req-9", costMillicents: 96, model: "elevenlabs/eleven_multilingual_v2" });
  }));

  it.effect("does not guess the voice's settings", () => Effect.gen(function* () {
    const { body } = yield* sentFor({ kind: "audio", model: elevenV4, prompt: "Hi", options: voice });
    expect(body).toEqual({ text: "Hi", model_id: "eleven_v4" });
  }));

  it("refuses to carry on with eleven_v3, and names the models that can", () => {
    expect(refused({ kind: "audio", model: elevenV3, prompt: "Hi", continueFrom: ["req-1"], options: voice }).message).toBe(
      "elevenlabs/eleven_v3 cannot do this: it does not carry on from earlier requests (elevenlabs/eleven_v4, elevenlabs/eleven_multilingual_v2, elevenlabs/eleven_flash_v2_5, elevenlabs/eleven_flash_v2 would)",
    );
  });

  it("refuses a fourth earlier request instead of leaving one out", () => {
    expect(refused({ kind: "audio", model: elevenV4, prompt: "Hi", continueFrom: ["1", "2", "3", "4"], options: voice }).message).toContain(
      "at most 3 earlier requests, and 4 were given",
    );
  });

  it("refuses text that the API would ignore", () => {
    const both = { ...voice, previousText: "Before" };
    expect(refused({ kind: "audio", model: elevenV4, prompt: "Hi", continueFrom: ["1"], options: both }).message).toContain("either previousText or continueFrom");
    const after = { ...voice, nextText: "After", nextRequestIds: ["2"] };
    expect(refused({ kind: "audio", model: elevenV4, prompt: "Hi", options: after }).message).toContain("either nextText or nextRequestIds");
  });

  it("has a speed only where the model does", () => {
    expectTypeOf(elevenMultilingualV2.encodeOptions).parameter(0).toHaveProperty("speed");
    expectTypeOf(elevenV4.encodeOptions).parameter(0).not.toHaveProperty("speed");
    expectTypeOf(elevenV3.encodeOptions).parameter(0).not.toHaveProperty("speed");
    // A wider object passes the compiler, but not the check.
    const fast = { ...voice, speed: 1.1 };
    expect(refused({ kind: "audio", model: elevenV4, prompt: "Hi", options: fast }).message).toContain("speed");
    expect(refused({ kind: "audio", model: elevenMultilingualV2, prompt: "Hi", options: { ...voice, speed: 2 } }).message).toContain("speed");
  });

  it.effect("does not take Flash for cheaper than its price, however the API counts", () => Effect.gen(function* () {
    const cost = (characters: string) =>
      Effect.map(sentFor({ kind: "audio", model: elevenFlashV25, prompt: "x".repeat(100), options: voice }, { "character-cost": characters }), ({ made }) => made.costMillicents);
    expect(yield* cost("50")).toBe(400);
    expect(yield* cost("100")).toBe(400);
  }));

  it.effect("falls back on the estimate when the API does not say what it cost", () => Effect.gen(function* () {
    const { made } = yield* sentFor({ kind: "audio", model: elevenV4, prompt: "x".repeat(100), options: voice }, { "character-cost": "" });
    expect(made.costMillicents).toBe(800);
  }));
});

describe("sound effects and music", () => {
  it.effect("sends a sound effect, and takes its cost from the answer", () => Effect.gen(function* () {
    const { made, url, body } = yield* sentFor(
      { kind: "audio", model: elevenSoundV3, prompt: "Waves", durationSec: 5, options: { loop: false, promptInfluence: 0.6, outputFormat: "wav_48000" } },
      { "character-cost": "200" },
    );
    expect(url).toBe("https://api.elevenlabs.io/v1/sound-generation?output_format=wav_48000");
    expect(body).toEqual({ text: "Waves", model_id: "eleven_text_to_sound_v3", duration_seconds: 5, loop: false, prompt_influence: 0.6 });
    expect(made.costMillicents).toBe(1000);
    expect(made.path).toMatch(/\.wav$/);
  }));

  it("refuses a loop as wav", () => {
    expect(refused({ kind: "audio", model: elevenSoundV3, prompt: "Waves", options: { loop: true, outputFormat: "wav_48000" } }).message).toContain("a loop as mp3 only");
  });

  it.effect("composes music for as long as was asked, at its price", () => Effect.gen(function* () {
    const { made, url, body } = yield* sentFor(
      { kind: "audio", model: elevenMusicV25, prompt: "A slow waltz", durationSec: 30, options: { instrumental: true } },
      { "song-id": "song-1" },
    );
    expect(url).toBe("https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128");
    expect(body).toEqual({ prompt: "A slow waltz", model_id: "music_v2_5", music_length_ms: 30_000, force_instrumental: true });
    expect(made).toMatchObject({ requestId: "song-1", costMillicents: 7500 });
  }));

  it("must know how long the music is", () => {
    expect(refused({ kind: "audio", model: elevenMusicV2, prompt: "A slow waltz" }).message).toContain("must be told the duration");
  });
});
