import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { classifyAspectRatio, type MediaProbe, type MediaProbeRequest, probeImageBuffer, probeMediaWith, ProgramFailed, type ProgramRun, type RunProgram } from "./probe";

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


/** The real program, as a worker would run it. */
const realPrograms: RunProgram = ({ command: [bin, ...args], timeoutSec }) =>
  Effect.callback<string, ProgramFailed>((resume) => {
    execFile(bin, args, { timeout: timeoutSec * 1000 }, (error, stdout, stderr) => {
      resume(error ? Effect.fail(new ProgramFailed({ reason: "failed", message: stderr })) : Effect.succeed(stdout));
    });
  });

/** A program that answers with this text, and remembers what it was asked. */
const answering = (text: string) => {
  const asked: Array<ProgramRun> = [];
  const run: RunProgram = (program) => {
    asked.push(program);
    return Effect.succeed(text);
  };
  return { asked, run };
};

const failing = (reason: ProgramFailed["reason"]): RunProgram => () => Effect.fail(new ProgramFailed({ reason, message: `ffprobe: ${reason}` }));

const neverAsked: RunProgram = () => Effect.die("no program is needed for this file");

const answerOf = (streams: ReadonlyArray<Record<string, string | number | object>>, format: Record<string, string> = {}): string => JSON.stringify({ streams, format });

/** A second of picture with a second and a half of sound, or only one of the two. */
const film = (dir: string, name: string, parts: "both" | "sound"): string => {
  const path = join(dir, name);
  const picture = ["-f", "lavfi", "-i", "testsrc=size=180x320:rate=30:duration=1"];
  const sound = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.5"];
  execFileSync("ffmpeg", ["-v", "error", "-y", ...(parts === "both" ? [...picture, ...sound, "-pix_fmt", "yuv420p"] : sound), path]);
  return path;
};

const aFile = (name: string, bytes: Uint8Array | string): string => {
  const path = join(tempDir(), name);
  writeFileSync(path, bytes);
  return path;
};

const probeWith = (run: RunProgram, request: MediaProbeRequest): Effect.Effect<MediaProbe> => Effect.orDie(probeMediaWith(run)(request));
const refusedWith = (run: RunProgram, request: MediaProbeRequest) => Effect.flip(probeMediaWith(run)(request));

describe("the shape of a picture", () => {
  it("is one of the shapes that films are posted in, or another", () => {
    expect(classifyAspectRatio(1080, 1920)).toBe("9:16");
    expect(classifyAspectRatio(1920, 1080)).toBe("16:9");
    expect(classifyAspectRatio(1080, 1350)).toBe("4:5");
    expect(classifyAspectRatio(1024, 1024)).toBe("1:1");
    expect(classifyAspectRatio(1000, 300)).toBe("other");
  });

  it("is read from the first bytes of a PNG, a WebP and a JPEG", () => {
    expect(probeImageBuffer(makePngHeader(1080, 1350))).toEqual({ mimeType: "image/png", width: 1080, height: 1350 });
    // 25-byte VP8L buffer (width=100, height=200 => bits = (99) | (199 << 14))
    const webp = new Uint8Array(25);
    webp.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    webp.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    webp.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
    const dv = new DataView(webp.buffer);
    dv.setUint32(21, 99 | (199 << 14), true);
    expect(probeImageBuffer(webp)).toEqual({ mimeType: "image/webp", width: 100, height: 200 });

    // JPEG with repeated 0xFF fill bytes before SOF0 ending right at byteLength
    const jpg = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xff, 0xc0, 0x00, 0x0b, 0x08, // fill 0xFF + SOF0
      0x04, 0x38, // height = 1080
      0x07, 0x80, // width = 1920
    ]);
    expect(probeImageBuffer(jpg)).toEqual({ mimeType: "image/jpeg", width: 1920, height: 1080 });
  });
});

describe("what a file of media is", () => {
  it.live("a video has a picture and a sound of their own, which may differ in length", () => Effect.gen(function* () {
    const probe = yield* probeWith(realPrograms, { path: film(tempDir(), "clip.mp4", "both") });
    expect(probe.kind).toBe("video");
    expect(probe.container).toContain("mp4");
    expect(probe.picture).toEqual({ width: 180, height: 320, aspect: "9:16", framesPerSecond: 30, codec: "h264", seconds: 1 });
    expect(probe.sound?.codec).toBe("aac");
    expect(probe.sound?.sampleRate).toBe(48_000);
    expect(probe.sound?.channels).toBe(1);
    expect(probe.sound?.seconds).toBeGreaterThan(1.4);
    expect(probe.seconds).toBeGreaterThan(1.4);
    expect(probe.sizeBytes).toBeGreaterThan(1000);
    expect(probe.cover).toBeNull();
  }));

  it.live("a sound has no picture", () => Effect.gen(function* () {
    const probe = yield* probeWith(realPrograms, { path: film(tempDir(), "voice.wav", "sound") });
    expect(probe).toMatchObject({ kind: "audio", container: "wav", picture: null, cover: null, seconds: 1.5, roundedSeconds: 1.5 });
    expect(probe.sound).toEqual({ codec: "pcm_s16le", sampleRate: 48_000, channels: 1, seconds: 1.5 });
  }));

  it.effect("the cover of a sound is no video", () => Effect.gen(function* () {
    const { run } = answering(
      answerOf(
        [
          { codec_type: "audio", codec_name: "mp3", sample_rate: "44100", channels: 2, duration: "30.000000" },
          { codec_type: "video", codec_name: "mjpeg", width: 500, height: 500, disposition: { attached_pic: 1 } },
        ],
        { format_name: "mp3", duration: "30.000000" },
      ),
    );
    const probe = yield* probeWith(run, { path: aFile("track.mp3", "sound") });
    expect(probe).toMatchObject({ kind: "audio", picture: null, cover: { width: 500, height: 500 } });
    expect(probe.sound).toEqual({ codec: "mp3", sampleRate: 44_100, channels: 2, seconds: 30 });
  }));

  it.effect("a picture is read from its first bytes, without a program", () => Effect.gen(function* () {
    const probe = yield* probeWith(neverAsked, { path: aFile("slide.png", makePngHeader(1080, 1350)) });
    expect(probe).toEqual({
      kind: "image",
      container: "png_pipe",
      sizeBytes: 24,
      seconds: null,
      roundedSeconds: null,
      bitrate: null,
      picture: { width: 1080, height: 1350, aspect: "4:5", framesPerSecond: null, codec: "png", seconds: null },
      sound: null,
      cover: null,
    });
  }));

  it.effect("a picture that only ffprobe can read is no video", () => Effect.gen(function* () {
    const { run } = answering(answerOf([{ codec_type: "video", codec_name: "bmp", width: 64, height: 64, avg_frame_rate: "25/1" }], { format_name: "bmp_pipe" }));
    const probe = yield* probeWith(run, { path: aFile("drawing.bmp", "BM not sniffed") });
    expect(probe).toMatchObject({ kind: "image", seconds: null, picture: { width: 64, height: 64, aspect: "1:1", framesPerSecond: null, codec: "bmp", seconds: null } });
  }));

  it.effect("its length is given as the file says it, and rounded to hundredths beside that", () => Effect.gen(function* () {
    const { run } = answering(
      answerOf(
        [
          { codec_type: "video", codec_name: "h264", width: 1080, height: 1920, avg_frame_rate: "30000/1001", duration: "12.345678" },
          { codec_type: "audio", codec_name: "aac", sample_rate: "44100", channels: 2, duration: "12.306009" },
        ],
        { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "12.345678", bit_rate: "480000.4" },
      ),
    );
    const probe = yield* probeWith(run, { path: aFile("short.mp4", "film") });
    expect(probe).toMatchObject({ kind: "video", seconds: 12.345678, roundedSeconds: 12.35, bitrate: 480_000 });
    expect(probe.picture?.seconds).toBe(12.345678);
    expect(probe.picture?.framesPerSecond).toBeCloseTo(29.97002997, 6);
    expect(probe.sound?.seconds).toBe(12.306009);
  }));

  it.effect("a track of a Matroska file has its length among its tags", () => Effect.gen(function* () {
    const { run } = answering(
      answerOf([{ codec_type: "video", codec_name: "vp9", width: 320, height: 240, avg_frame_rate: "25/1", tags: { DURATION: "00:01:02.500000000" } }], { format_name: "matroska,webm", duration: "62.533000" }),
    );
    expect((yield* probeWith(run, { path: aFile("clip.webm", "film") })).picture?.seconds).toBe(62.5);
  }));

  it.effect("what it could not learn is null, and never 0", () => Effect.gen(function* () {
    const { run } = answering(
      answerOf(
        [
          { codec_type: "video", width: 0, height: 0, avg_frame_rate: "0/0", r_frame_rate: "0/0", duration: "N/A" },
          { codec_type: "audio", sample_rate: "0", channels: 0 },
        ],
        { duration: "0.000000", bit_rate: "N/A" },
      ),
    );
    expect(yield* probeWith(run, { path: aFile("odd.mkv", "film") })).toMatchObject({
      kind: "video",
      container: null,
      seconds: null,
      roundedSeconds: null,
      bitrate: null,
      picture: { width: null, height: null, aspect: null, framesPerSecond: null, codec: null, seconds: null },
      sound: { codec: null, sampleRate: null, channels: null, seconds: null },
    });
  }));

  it.effect("a file with neither picture nor sound is something else", () => Effect.gen(function* () {
    const { run } = answering(answerOf([{ codec_type: "subtitle", codec_name: "subrip" }], { format_name: "srt" }));
    expect(yield* probeWith(run, { path: aFile("words.srt", "1") })).toMatchObject({ kind: "other", picture: null, sound: null });
  }));
});

describe("a file that cannot be read", () => {
  it.effect("fails and says why: there is none, or it is a folder", () => Effect.gen(function* () {
    const dir = tempDir();
    mkdirSync(join(dir, "folder.png"));
    expect(yield* refusedWith(neverAsked, { path: join(dir, "gone.mp4") })).toMatchObject({ _tag: "MediaUnreadable", reason: "no_file", path: join(dir, "gone.mp4") });
    expect((yield* refusedWith(neverAsked, { path: join(dir, "folder.png") })).reason).toBe("no_file");
  }));

  it.live("fails when it is no media, with what ffprobe said of it", () => Effect.gen(function* () {
    const refused = yield* refusedWith(realPrograms, { path: aFile("clip.mp4", "not a video") });
    expect(refused.reason).toBe("not_media");
    expect(refused.message).toMatch(/clip\.mp4.*Invalid data/s);
  }));

  it.effect("fails when ffprobe is not there, takes too long or says nothing that can be read", () => Effect.gen(function* () {
    const path = aFile("clip.mp4", "film");
    expect((yield* refusedWith(failing("not_started"), { path })).reason).toBe("no_program");
    expect((yield* refusedWith(failing("timed_out"), { path })).reason).toBe("timed_out");
    expect((yield* refusedWith(answering("<html>").run, { path })).reason).toBe("no_answer");
  }));

  it.effect("ffprobe has as long as the caller says, and a quarter of a minute otherwise", () => Effect.gen(function* () {
    const { asked, run } = answering(answerOf([{ codec_type: "audio" }]));
    const path = aFile("voice.wav", "sound");
    yield* probeWith(run, { path });
    yield* probeWith(run, { path, timeoutSec: 3 });
    expect(asked.map(({ timeoutSec }) => timeoutSec)).toEqual([15, 3]);
  }));
});

describe("the containers that a caller allows", () => {
  it.live("are the only ones that ffprobe opens", () => Effect.gen(function* () {
    const path = film(tempDir(), "clip.mp4", "both");
    expect((yield* probeWith(realPrograms, { path, containers: ["mov", "wav"] })).kind).toBe("video");
    const refused = yield* refusedWith(realPrograms, { path, containers: ["wav", "mp3"] });
    expect(refused.reason).toBe("container_not_allowed");
    expect(refused.message).toContain("wav, mp3");
  }));

  it.effect("are given to ffprobe as its list, and the file by its whole path, so that it is no option and no address", () => Effect.gen(function* () {
    const { asked, run } = answering(answerOf([{ codec_type: "audio" }]));
    const path = aFile("-voice.wav", "sound");
    yield* probeWith(run, { path, containers: ["wav", "mp3"] });
    yield* probeWith(run, { path });
    const [held, free] = asked.map(({ command }) => command);
    expect(held?.slice(held.indexOf("-format_whitelist"), held.indexOf("-format_whitelist") + 2)).toEqual(["-format_whitelist", "wav,mp3"]);
    expect(held?.slice(-2)).toEqual(["-i", `file:${path}`]);
    expect(free).not.toContain("-format_whitelist");
  }));

  it.effect("hold a picture too, and no program is asked with a list that is none", () => Effect.gen(function* () {
    const picture = aFile("slide.png", makePngHeader(1080, 1350));
    expect((yield* refusedWith(neverAsked, { path: picture, containers: ["mov"] })).reason).toBe("container_not_allowed");
    expect((yield* probeWith(neverAsked, { path: picture, containers: ["png_pipe"] })).kind).toBe("image");
    const sound = aFile("voice.wav", "sound");
    expect((yield* refusedWith(neverAsked, { path: sound, containers: [] })).reason).toBe("container_not_allowed");
    expect((yield* refusedWith(neverAsked, { path: sound, containers: ["wav,concat"] })).reason).toBe("container_not_allowed");
  }));
});
