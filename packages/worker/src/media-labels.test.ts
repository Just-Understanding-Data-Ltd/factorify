import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { vi } from "vitest";
import { labelMediaFile } from "./media-labels";
import { fakeProgram } from "./testing";

const makePngHeader = (width: number, height: number): Uint8Array => {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(buf.buffer);
  dv.setUint32(8, 13, false);
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  dv.setUint32(16, width, false);
  dv.setUint32(20, height, false);
  return buf;
};

/** An ffprobe that answers with this, whatever it is asked. */
const ffprobeSays = (answer: string | object): void => {
  const bin = tempDir();
  fakeProgram(bin, "ffprobe", [`echo '${typeof answer === "string" ? answer : JSON.stringify(answer)}'`]);
  vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
};

const aFile = (name: string, bytes: Uint8Array | string = "bytes"): string => {
  const path = join(tempDir(), name);
  writeFileSync(path, bytes);
  return path;
};

describe("the label of a media file", () => {
  it.live("has the size, length, frames and codecs of a video, rounded to hundredths", () => Effect.gen(function* () {
    ffprobeSays({
      streams: [
        { codec_type: "video", codec_name: "h264", width: 1080, height: 1920, avg_frame_rate: "30000/1001" },
        { codec_type: "audio", codec_name: "aac" },
      ],
      format: { duration: "42.5049", bit_rate: "480000" },
    });
    const path = aFile("short.mp4", "film");
    expect(yield* labelMediaFile(path, 2, "video/mp4")).toEqual({
      index: 2,
      filename: "short.mp4",
      mediaKind: "video",
      mimeType: "video/mp4",
      sizeBytes: 4,
      width: 1080,
      height: 1920,
      aspectRatioCategory: "9:16",
      durationSeconds: 42.5,
      fps: 29.97,
      hasVideo: true,
      hasAudio: true,
      videoCodec: "h264",
      audioCodec: "aac",
      bitrate: 480_000,
    });
  }));

  it.live("takes the cover of a sound for no video, and still says its size", () => Effect.gen(function* () {
    ffprobeSays({
      streams: [
        { codec_type: "audio", codec_name: "mp3" },
        { codec_type: "video", codec_name: "mjpeg", width: 500, height: 500, disposition: { attached_pic: 1 } },
      ],
      format: { duration: "30.0" },
    });
    expect(yield* labelMediaFile(aFile("track.mp3"), 0, "audio/mpeg")).toEqual({
      index: 0,
      filename: "track.mp3",
      mediaKind: "audio",
      mimeType: "audio/mpeg",
      sizeBytes: 5,
      width: 500,
      height: 500,
      aspectRatioCategory: "1:1",
      durationSeconds: 30,
      hasVideo: false,
      hasAudio: true,
      audioCodec: "mp3",
    });
  }));

  it.live("reads the size of pictures from their first bytes, without ffprobe", () => Effect.gen(function* () {
    vi.stubEnv("PATH", tempDir());
    const slides = [aFile("slide-1.png", makePngHeader(1080, 1350)), aFile("slide-2.jpg", makePngHeader(1080, 1920))];
    const [first, second] = yield* Effect.forEach(slides, (file, index) => labelMediaFile(file, index, index === 0 ? "image/png" : "image/jpeg"));
    expect(first).toEqual({ index: 0, filename: "slide-1.png", mediaKind: "image", mimeType: "image/png", sizeBytes: 24, width: 1080, height: 1350, aspectRatioCategory: "4:5", hasVideo: false, hasAudio: false });
    expect(second).toMatchObject({ index: 1, mimeType: "image/png", aspectRatioCategory: "9:16" });
  }));

  it.live("a picture by its name is no video, whatever ffprobe finds in it", () => Effect.gen(function* () {
    ffprobeSays({ streams: [{ codec_type: "video", codec_name: "svg", width: 64, height: 64, avg_frame_rate: "25/1" }], format: { format_name: "svg_pipe", duration: "0.04" } });
    expect(yield* labelMediaFile(aFile("mark.svg", "<svg/>"), 0, "image/svg+xml")).toEqual({
      index: 0,
      filename: "mark.svg",
      mediaKind: "image",
      mimeType: "image/svg+xml",
      sizeBytes: 6,
      width: 64,
      height: 64,
      aspectRatioCategory: "1:1",
      hasVideo: false,
      hasAudio: false,
    });
  }));

  it.live("falls back on what the name says when ffprobe is not there or refuses the file", () => Effect.gen(function* () {
    vi.stubEnv("PATH", tempDir());
    expect(yield* labelMediaFile(aFile("clip.mp4", "not a video"), 0, "video/mp4")).toEqual({ index: 0, filename: "clip.mp4", mimeType: "video/mp4", sizeBytes: 11, mediaKind: "video", hasVideo: true, hasAudio: false });
    const bin = tempDir();
    fakeProgram(bin, "ffprobe", ["exit 1"]);
    vi.stubEnv("PATH", bin);
    expect(yield* labelMediaFile(aFile("voice.wav", "no sound"), 0, "audio/wav")).toMatchObject({ mediaKind: "audio", hasVideo: false, hasAudio: true, sizeBytes: 8 });
  }));

  it.live("says only the size of a file whose answer cannot be read, and nothing of what is no file", () => Effect.gen(function* () {
    ffprobeSays("<html>");
    expect(yield* labelMediaFile(aFile("clip.mp4"), 0, "video/mp4")).toEqual({ index: 0, filename: "clip.mp4", mimeType: "video/mp4", sizeBytes: 5, mediaKind: "other", hasVideo: false, hasAudio: false });
    const folder = join(tempDir(), "folder.png");
    mkdirSync(folder);
    expect(yield* labelMediaFile(folder, 0, "image/png")).toMatchObject({ sizeBytes: 0, mediaKind: "other" });
    expect(yield* labelMediaFile(join(folder, "gone.mp4"), 0, "video/mp4")).toMatchObject({ sizeBytes: 0, mediaKind: "other", hasVideo: false });
  }));
});
