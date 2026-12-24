import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect } from "effect";
import { defineModel, type MediaAsk, mediaRequest, noOptions, type NoOptions } from "./model";
import type { GeneratedMedia, MediaKind } from "./request";
import { fakeTalkingHead, fakeVideo } from "./testing";

const frame = { kind: "image", role: "first-frame", uri: "https://example.com/a.png" } as const;
const speech = { kind: "audio", role: "lip-sync", uri: "https://example.com/a.wav" } as const;
const earlier: GeneratedMedia = {
  uri: "https://example.com/a.mp4",
  sha256: "a".repeat(64),
  mimeType: "video/mp4",
  bytes: 10,
  model: "fake/video/large",
  requestId: "req-1",
  costMillicents: 4000,
};

const refused = <K extends MediaKind, O>(ask: MediaAsk<K, O>) => Effect.runSync(Effect.flip(mediaRequest(ask)));

describe("asking a model", () => {
  it.effect("turns an ask into one plain request", () => Effect.gen(function* () {
    const request = yield* mediaRequest({
      kind: "video",
      model: fakeVideo,
      prompt: "A tide pool",
      references: [
        { kind: "image", role: "first-frame", artifact: { ...earlier, mimeType: "image/png" } },
        { kind: "image", role: "style", uri: "https://example.com/s.png", strength: 0.4 },
      ],
      continueFrom: [earlier],
      durationSec: 8,
      aspectRatio: "16:9",
      seed: 7,
      options: { camera: "orbit" },
    });
    expect(request).toEqual({
      kind: "video",
      model: "fake/video/large",
      prompt: "A tide pool",
      references: [
        { kind: "image", role: "first-frame", uri: earlier.uri, sha256: earlier.sha256, mimeType: "image/png" },
        { kind: "image", role: "style", uri: "https://example.com/s.png", strength: 0.4 },
      ],
      continueFrom: ["req-1"],
      durationSec: 8,
      aspectRatio: "16:9",
      seed: 7,
      options: { camera: "orbit" },
    });
    expect(yield* fakeVideo.check(request)).toBe(8000);
  }));

  // @spec INV-WF-095
  it.effect("refuses a call whose price it cannot tell, so that no limit is passed unseen", () => Effect.gen(function* () {
    const unpriced = defineModel({ provider: "fake", id: "unpriced", kind: "image", prompt: { required: true }, options: noOptions, estimateMillicents: () => Number.NaN, family: () => [] });
    const error = yield* Effect.flip(Effect.flatMap(mediaRequest({ kind: "image", model: unpriced, prompt: "A crab" }), unpriced.check));
    expect(error.message).toContain("cannot tell what this would cost");
  }));

  it("says what a model does not take, and which models of the provider do", () => {
    const error = refused({ kind: "video", model: fakeTalkingHead, references: [frame, speech], continueFrom: ["req-1"], seed: 3 });
    expect(error.problems).toEqual([
      { about: "continueFrom", message: "it does not carry on from earlier requests", modelsThatDo: ["fake/video/large"] },
      { about: "seed", message: "it takes no seed", modelsThatDo: ["fake/video/large"] },
    ]);
    expect(error.message).toBe(
      "fake/video/talking-head cannot do this: it does not carry on from earlier requests (fake/video/large would); it takes no seed (fake/video/large would)",
    );
    expect(error.signature).toBe("media_refused");
  });

  it.each<readonly [string, Partial<Omit<MediaAsk<"video", NoOptions>, "kind" | "model" | "options">>]>([
    ["it needs a prompt", { prompt: " " }],
    ["at most 500 characters, and this one is 501", { prompt: "x".repeat(501) }],
    ["it takes no voice audio", { references: [{ kind: "audio", role: "voice", uri: "file:///v.wav" }] }],
    ["it takes no subject video", { references: [{ kind: "video", role: "subject", uri: "file:///v.mp4" }] }],
    ["at most 1 first-frame image, and 2 were given", { references: [frame, frame] }],
    ["no strength for a first-frame image", { references: [{ ...frame, strength: 0.5 }] }],
    ["a strength is from 0 to 1", { references: [{ kind: "image", role: "style", uri: "file:///s.png", strength: 2 }] }],
    ["at most 1 earlier request, and 2 were given", { continueFrom: ["a", "b"] }],
    ["cannot carry on from work of other/x", { continueFrom: [{ ...earlier, model: "other/x" }] }],
    ["its duration is 4, 8 seconds, not 5", { durationSec: 5 }],
    ["its aspect ratio is 16:9, 9:16, not 1:1", { aspectRatio: "1:1" }],
    ["its seed is a whole number from 0 to 100, not 101", { seed: 101 }],
  ])("refuses: %s", (message, change) => {
    expect(refused({ kind: "video", model: fakeVideo, prompt: "Tides", durationSec: 4, ...change }).message).toContain(message);
  });

  it("counts references of all roles together", () => {
    const subject = { kind: "image", role: "subject", uri: "file:///s.png" } as const;
    const error = refused({ kind: "video", model: fakeVideo, prompt: "Tides", durationSec: 4, references: [frame, speech, subject, subject, subject] });
    expect(error.problems).toEqual([{ about: "references", message: "it takes at most 4 references in all, and 5 were given", modelsThatDo: [] }]);
  });

  it("needs what a model cannot do without", () => {
    expect(refused({ kind: "video", model: fakeTalkingHead, references: [frame] }).message).toContain("it needs 1 lip-sync audio");
    expect(refused({ kind: "video", model: fakeVideo, prompt: "Tides" }).message).toContain("it must be told the duration");
  });

  it("has only the options its model declares", () => {
    type Camera = "still" | "orbit";
    expectTypeOf(fakeVideo.encodeOptions).parameter(0).toEqualTypeOf<{ readonly camera?: Camera }>();
    expectTypeOf<Extract<MediaAsk<"video", { readonly voiceId: string }>, { readonly model: object }>>().toHaveProperty("options").toEqualTypeOf<{ readonly voiceId: string }>();
    // As a plugin in JavaScript could ask.
    const settings: Record<string, "orbit"> = { zoom: "orbit" };
    expect(refused({ kind: "video", model: fakeVideo, prompt: "Tides", durationSec: 4, options: settings }).problems).toMatchObject([{ about: "options" }]);
  });

  it.effect("makes only the kind that was asked for", () => Effect.gen(function* () {
    const request = yield* mediaRequest({ kind: "audio", model: fakeVideo.name, prompt: "Tides" });
    expect((yield* Effect.flip(fakeVideo.check(request))).message).toContain("it makes video, not audio");
  }));

  it("takes no options for a model given by name, whose settings the compiler cannot check", () => {
    expectTypeOf<Extract<MediaAsk<"video", { readonly voiceId: string }>, { readonly model: string }>["options"]>().toEqualTypeOf<undefined>();
  });
});
