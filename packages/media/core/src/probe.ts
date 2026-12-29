/**
 * What a picture, a video or a sound on this machine is: its size, its length and what it is made of.
 * One question, for any factory and any agent. Pictures are read from their first bytes, video and sound by ffprobe.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Effect, Option, Schema } from "effect";

/** The shapes that films are posted in. */
export const AspectRatio = Schema.Literals(["9:16", "16:9", "1:1", "4:5", "other"]);
export type AspectRatio = typeof AspectRatio.Type;

export const MediaProbeRequest = Schema.Struct({
  /** A file of this machine. */
  path: Schema.String,
  /**
   * The only containers that may be opened, as ffmpeg names them: "mov" (which is MP4 too), "matroska", "wav", "mp3",
   * and "png_pipe", "jpeg_pipe", "webp_pipe" and "gif" for pictures. Give it whenever somebody else names the file:
   * left to itself, ffprobe opens whatever a playlist or a script names, anywhere on the machine.
   */
  containers: Schema.optionalKey(Schema.Array(Schema.String)),
  /** How long ffprobe may take. 15 without it. */
  timeoutSec: Schema.optionalKey(Schema.Number),
  /** What the caller knows the file to be. A sound then has no video whatever its cover says, and only a picture is read as one. */
  mimeType: Schema.optionalKey(Schema.String),
});
export type MediaProbeRequest = typeof MediaProbeRequest.Type;

const Seconds = Schema.NullOr(Schema.Number);

/** The picture of a video, or a still. A still has no frames per second and no length. */
export const ProbedPicture = Schema.Struct({
  width: Schema.NullOr(Schema.Number),
  height: Schema.NullOr(Schema.Number),
  aspect: Schema.NullOr(AspectRatio),
  framesPerSecond: Schema.NullOr(Schema.Number),
  codec: Schema.NullOr(Schema.String),
  seconds: Seconds,
});

export const ProbedSound = Schema.Struct({
  codec: Schema.NullOr(Schema.String),
  sampleRate: Schema.NullOr(Schema.Number),
  channels: Schema.NullOr(Schema.Number),
  seconds: Seconds,
});

/** What was learnt of a file. Null is what could not be learnt: nothing here is 0 for want of an answer. */
export const MediaProbe = Schema.Struct({
  kind: Schema.Literals(["video", "audio", "image", "other"]),
  /** As ffmpeg names it. */
  container: Schema.NullOr(Schema.String),
  sizeBytes: Schema.Number,
  /** The length of the whole file, as the file says it. Its picture and its sound may each be shorter. */
  seconds: Seconds,
  /** The same, to hundredths. */
  roundedSeconds: Seconds,
  /** Bits per second. */
  bitrate: Schema.NullOr(Schema.Number),
  picture: Schema.NullOr(ProbedPicture),
  sound: Schema.NullOr(ProbedSound),
  /** A picture in the file that is not its film, such as the cover of a song. */
  cover: Schema.NullOr(Schema.Struct({ width: Schema.Number, height: Schema.Number })),
});
export type MediaProbe = typeof MediaProbe.Type;

/** Nothing was learnt of the file, and `reason` says which kind of trouble it was. */
export class MediaUnreadable extends Schema.TaggedError<MediaUnreadable>()("MediaUnreadable", {
  reason: Schema.Literals(["no_file", "no_program", "timed_out", "not_media", "container_not_allowed", "no_answer"]),
  message: Schema.String,
  path: Schema.String,
}) {}

/** A program to run to its end. */
export interface ProgramRun {
  readonly command: readonly [string, ...ReadonlyArray<string>];
  readonly timeoutSec: number;
}

export class ProgramFailed extends Schema.TaggedError<ProgramFailed>()("ProgramFailed", {
  reason: Schema.Literals(["not_started", "timed_out", "failed"]),
  /** What it wrote of its failure. */
  message: Schema.String,
}) {}

const isProgramFailed = Schema.is(ProgramFailed);

/** How programs are run where the probe is used: it answers with what the program printed. */
export type RunProgram<E = never> = (run: ProgramRun) => Effect.Effect<string, ProgramFailed | E>;

const RawFfprobeStream = Schema.Struct({
  codec_type: Schema.optionalKey(Schema.String),
  codec_name: Schema.optionalKey(Schema.String),
  width: Schema.optionalKey(Schema.Number),
  height: Schema.optionalKey(Schema.Number),
  avg_frame_rate: Schema.optionalKey(Schema.String),
  r_frame_rate: Schema.optionalKey(Schema.String),
  duration: Schema.optionalKey(Schema.String),
  sample_rate: Schema.optionalKey(Schema.String),
  channels: Schema.optionalKey(Schema.Number),
  disposition: Schema.optionalKey(Schema.Struct({ attached_pic: Schema.optionalKey(Schema.Number) })),
  tags: Schema.optionalKey(Schema.Struct({ DURATION: Schema.optionalKey(Schema.String) })),
});

const RawFfprobeJson = Schema.Struct({
  streams: Schema.optionalKey(Schema.Array(RawFfprobeStream)),
  format: Schema.optionalKey(
    Schema.Struct({
      format_name: Schema.optionalKey(Schema.String),
      duration: Schema.optionalKey(Schema.String),
      bit_rate: Schema.optionalKey(Schema.String),
    }),
  ),
});

const decodeFfprobeJson = Schema.decodeOption(Schema.fromJsonString(RawFfprobeJson));

/** Only what the probe reads, so that the answer for a file with many tracks and tags stays short. */
const ENTRIES =
  "format=format_name,duration,bit_rate:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration,sample_rate,channels:stream_disposition=attached_pic:stream_tags=DURATION";

const DEFAULT_TIMEOUT_SEC = 15;

const isNear = (ratio: number, target: number): boolean => Math.abs(ratio - target) <= 0.04;

export const classifyAspectRatio = (width?: number | null, height?: number | null): AspectRatio => {
  if (!width || !height || width <= 0 || height <= 0) return "other";
  const ratio = width / height;
  if (isNear(ratio, 9 / 16)) return "9:16";
  if (isNear(ratio, 16 / 9)) return "16:9";
  if (isNear(ratio, 1)) return "1:1";
  if (isNear(ratio, 4 / 5)) return "4:5";
  return "other";
};

/** The four letters that name a chunk. */
const chunkAt = (buf: Uint8Array, start: number): string => String.fromCharCode(...buf.subarray(start, start + 4));

/** What the first bytes of a PNG, JPEG, WebP or GIF say about it. */
export const probeImageBuffer = (
  buf: Uint8Array,
): { readonly mimeType: string; readonly width: number; readonly height: number } | null => {
  if (buf.byteLength < 12) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16, height@20 (big-endian uint32)
  if (buf.byteLength >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: "image/png", width: dv.getUint32(16, false), height: dv.getUint32(20, false) };
  }

  // GIF: GIF87a / GIF89a, width@6, height@8 (little-endian uint16)
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { mimeType: "image/gif", width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  }

  // WebP: RIFF....WEBP (VP8L needs 25 bytes, VP8X and VP8 need 30 bytes)
  if (buf.byteLength >= 25 && chunkAt(buf, 0) === "RIFF" && chunkAt(buf, 8) === "WEBP") {
    const chunk = chunkAt(buf, 12);
    if (chunk === "VP8X" && buf.byteLength >= 30) {
      const w = 1 + ((buf[24] ?? 0) | ((buf[25] ?? 0) << 8) | ((buf[26] ?? 0) << 16));
      const h = 1 + ((buf[27] ?? 0) | ((buf[28] ?? 0) << 8) | ((buf[29] ?? 0) << 16));
      return { mimeType: "image/webp", width: w, height: h };
    }
    if (chunk === "VP8 " && buf.byteLength >= 30) {
      return { mimeType: "image/webp", width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
    }
    if (chunk === "VP8L") {
      const bits = dv.getUint32(21, true);
      return { mimeType: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }

  // JPEG: FF D8 ... scan SOF0/SOF1/SOF2/SOF3 markers (FF C0..C3)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < buf.byteLength) {
      if (buf[offset] !== 0xff) break;
      while (offset + 1 < buf.byteLength && buf[offset + 1] === 0xff) {
        offset += 1;
      }
      if (offset + 1 >= buf.byteLength) break;
      const marker = buf[offset + 1] ?? 0;
      // Standalone markers without length field (RST0..7, SOI, EOI, TEM)
      if ((marker >= 0xd0 && marker <= 0xd9) || marker === 0x01) {
        offset += 2;
        continue;
      }
      // Start of Scan ends image headers
      if (marker === 0xda) break;
      if (offset + 4 > buf.byteLength) break;
      const len = dv.getUint16(offset + 2, false);
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
        if (offset + 9 > buf.byteLength) break;
        return {
          mimeType: "image/jpeg",
          height: dv.getUint16(offset + 5, false),
          width: dv.getUint16(offset + 7, false),
        };
      }
      if (len < 2) break;
      offset += 2 + len;
    }
  }

  return null;
};

/** A number that says something: ffprobe writes "N/A" and 0 for what it does not know. */
const known = (raw: string | number | undefined): number | null => {
  const value = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
};

const hundredths = (value: number): number => Math.round(value * 100) / 100;

/** "30000/1001", or a number. */
const framesPerSecondOf = (raw?: string): number | null => {
  const [above, below = "1"] = (raw ?? "").split("/");
  const [frames, per] = [known(above), known(below)];
  return frames === null || per === null ? null : frames / per;
};

/** Seconds from hours:minutes:seconds, as Matroska writes the length of a track among its tags. */
const clockSeconds = (clock?: string): number | null => {
  const parts = (clock ?? "").split(":").map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return null;
  return known(parts.reduce((sum, part) => sum * 60 + part, 0));
};

type RawStream = typeof RawFfprobeStream.Type;

const secondsOf = (stream: RawStream): number | null => known(stream.duration) ?? clockSeconds(stream.tags?.DURATION);

const sizeOf = ({ width, height }: { readonly width?: number | undefined; readonly height?: number | undefined }) => {
  const size = { width: known(width), height: known(height) };
  return { ...size, aspect: size.width === null || size.height === null ? null : classifyAspectRatio(size.width, size.height) };
};

/** A container that holds one picture and no film: "png_pipe", "image2". */
const isStill = (container: string | null): boolean => container !== null && /^(?:image2|\w+_pipe|gif|apng)$/.test(container);

/** What ffprobe answered about a file. The cover of a sound is no video. */
const readAnswer = (raw: typeof RawFfprobeJson.Type, sizeBytes: number, mimeType: string | undefined): MediaProbe => {
  const streams = raw.streams ?? [];
  const container = raw.format?.format_name || null;
  const saysPicture = mimeType?.startsWith("image/") ?? false;
  const saysSound = mimeType?.startsWith("audio/") ?? false;
  const filmed = saysSound ? undefined : streams.find((stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1);
  const heard = streams.find((stream) => stream.codec_type === "audio");
  const still = saysPicture || (filmed !== undefined && mimeType === undefined && isStill(container));
  const beside = filmed === undefined ? sizeOf(streams.find((stream) => typeof stream.width === "number") ?? {}) : undefined;
  const seconds = still ? null : known(raw.format?.duration);
  const bitrate = known(raw.format?.bit_rate);
  return {
    kind: still ? "image" : filmed ? "video" : heard ? "audio" : "other",
    container,
    sizeBytes,
    seconds,
    roundedSeconds: seconds === null ? null : hundredths(seconds),
    bitrate: bitrate === null ? null : Math.round(bitrate),
    picture:
      filmed === undefined
        ? null
        : {
            ...sizeOf(filmed),
            framesPerSecond: still ? null : (framesPerSecondOf(filmed.avg_frame_rate) ?? framesPerSecondOf(filmed.r_frame_rate)),
            codec: filmed.codec_name || null,
            seconds: still ? null : secondsOf(filmed),
          },
    sound: heard === undefined ? null : { codec: heard.codec_name || null, sampleRate: known(heard.sample_rate), channels: known(heard.channels), seconds: secondsOf(heard) },
    cover: beside === undefined || beside.width === null || beside.height === null ? null : { width: beside.width, height: beside.height },
  };
};

/** The first bytes of a file; none when it cannot be read. */
const firstBytes = (filePath: string, most: number): Uint8Array => {
  try {
    const file = openSync(filePath, "r");
    try {
      const bytes = new Uint8Array(most);
      return bytes.subarray(0, readSync(file, bytes, 0, most, 0));
    } finally {
      closeSync(file);
    }
  } catch {
    return new Uint8Array();
  }
};

/** The pictures that are read without ffprobe, as ffmpeg names their container and their codec. */
const SNIFFED: Readonly<Record<string, { readonly container: string; readonly codec: string }>> = {
  "image/png": { container: "png_pipe", codec: "png" },
  "image/jpeg": { container: "jpeg_pipe", codec: "mjpeg" },
  "image/webp": { container: "webp_pipe", codec: "webp" },
  "image/gif": { container: "gif", codec: "gif" },
};

/** The picture that the first 64 kB of a file show, if it is one. */
const sniffed = (path: string, sizeBytes: number): MediaProbe | undefined => {
  const found = probeImageBuffer(firstBytes(path, 65_536));
  const named = found === null ? undefined : SNIFFED[found.mimeType];
  if (found === null || named === undefined) return undefined;
  return {
    kind: "image",
    container: named.container,
    sizeBytes,
    seconds: null,
    roundedSeconds: null,
    bitrate: null,
    picture: { ...sizeOf(found), framesPerSecond: null, codec: named.codec, seconds: null },
    sound: null,
    cover: null,
  };
};

/**
 * Asks what a file is. `run` is how programs are run where this is used, so that ffprobe is watched, stopped and
 * counted as every other program there. It fails with `MediaUnreadable` when nothing can be learnt, and never guesses.
 */
export const probeMediaWith =
  <E = never>(run: RunProgram<E>) =>
  (request: MediaProbeRequest): Effect.Effect<MediaProbe, MediaUnreadable | E> =>
    Effect.gen(function* () {
      const { containers, mimeType, timeoutSec = DEFAULT_TIMEOUT_SEC } = request;
      const path = resolve(request.path);
      const unreadable = (reason: MediaUnreadable["reason"], message: string) => new MediaUnreadable({ reason, message, path });
      const notAllowed = (what: string) => unreadable("container_not_allowed", `${path} ${what}. Allowed: ${containers?.join(", ") || "nothing"}`);

      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile()) return yield* unreadable("no_file", `${path} is ${stat === undefined ? "not there" : "no file"}`);
      // A comma would be a second name, and anything else no name that ffmpeg has.
      if (containers?.some((name) => !/^\w+$/.test(name)) || containers?.length === 0) return yield* notAllowed("cannot be opened with this list of containers");

      const picture = mimeType === undefined || mimeType.startsWith("image/") ? sniffed(path, stat.size) : undefined;
      if (picture !== undefined) {
        const { container } = picture;
        return containers === undefined || (container !== null && containers.includes(container)) ? picture : yield* notAllowed(`is a ${container}, which is not allowed`);
      }

      const answer = yield* run({
        command: [
          "ffprobe",
          "-v",
          "error",
          "-print_format",
          "json",
          "-show_entries",
          ENTRIES,
          ...(containers === undefined ? [] : ["-format_whitelist", containers.join(",")]),
          // As a file by its whole path, so that a name can be neither an option nor an address.
          "-i",
          `file:${path}`,
        ],
        timeoutSec,
      }).pipe(
        Effect.catchIf(isProgramFailed, ({ reason, message }) => {
          const said = message.trim();
          if (reason === "not_started") return Effect.fail(unreadable("no_program", `ffprobe could not be started, so nothing is known of ${path}. ${said}`));
          if (reason === "timed_out") return Effect.fail(unreadable("timed_out", `ffprobe had not read ${path} after ${timeoutSec} s`));
          if (/not on whitelist/i.test(said)) return Effect.fail(notAllowed("is in a container that is not allowed"));
          return Effect.fail(unreadable("not_media", `${path} is no picture, video or sound that ffprobe can open. ${said}`));
        }),
      );
      const raw = decodeFfprobeJson(answer);
      if (Option.isNone(raw)) return yield* unreadable("no_answer", `What ffprobe said of ${path} cannot be read: ${answer.slice(0, 200)}`);
      return readAnswer(raw.value, stat.size, mimeType);
    });
