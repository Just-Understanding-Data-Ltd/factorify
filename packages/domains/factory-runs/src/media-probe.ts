import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { Effect, Option, Schema } from "effect";

export type AspectRatioCategory = "9:16" | "16:9" | "1:1" | "4:5" | "other";
export type ProbedMediaKind = "video" | "image" | "audio" | "document" | "other";

export interface MediaItemProbe {
  readonly index: number;
  readonly filename: string;
  readonly mediaKind: ProbedMediaKind;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly aspectRatioCategory?: AspectRatioCategory;
  readonly durationSeconds?: number;
  readonly fps?: number;
  readonly hasVideo: boolean;
  readonly hasAudio: boolean;
  readonly videoCodec?: string;
  readonly audioCodec?: string;
  readonly bitrate?: number;
}

export interface ProbedArraySummary {
  readonly itemCount: number;
  readonly totalBytes: number;
  readonly totalDurationSeconds: number;
  readonly mediaKinds: ReadonlyArray<ProbedMediaKind>;
  readonly aspectRatios: ReadonlyArray<AspectRatioCategory>;
  readonly hasAnyVideo: boolean;
  readonly hasAnyAudio: boolean;
}

const RawFfprobeStream = Schema.Struct({
  codec_type: Schema.optionalKey(Schema.String),
  codec_name: Schema.optionalKey(Schema.String),
  width: Schema.optionalKey(Schema.Number),
  height: Schema.optionalKey(Schema.Number),
  avg_frame_rate: Schema.optionalKey(Schema.String),
  r_frame_rate: Schema.optionalKey(Schema.String),
  disposition: Schema.optionalKey(Schema.Struct({ attached_pic: Schema.optionalKey(Schema.Number) })),
});

const RawFfprobeJson = Schema.Struct({
  streams: Schema.optionalKey(Schema.Array(RawFfprobeStream)),
  format: Schema.optionalKey(
    Schema.Struct({
      duration: Schema.optionalKey(Schema.String),
      size: Schema.optionalKey(Schema.String),
      bit_rate: Schema.optionalKey(Schema.String),
    }),
  ),
});

const decodeFfprobeJson = Schema.decodeOption(Schema.fromJsonString(RawFfprobeJson));

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".md": "text/markdown",
  ".json": "application/json",
  ".txt": "text/plain",
};

/** What a file's name says it is. */
export const mimeTypeOf = (filename: string): string => MIME_BY_EXT[extname(filename).toLowerCase()] ?? "application/octet-stream";

const withinTol = (val: number, target: number, tol = 0.04): boolean => Math.abs(val - target) <= tol;

export const classifyAspectRatio = (width?: number, height?: number): AspectRatioCategory => {
  if (!width || !height || width <= 0 || height <= 0) return "other";
  const ratio = width / height;
  if (withinTol(ratio, 9 / 16)) return "9:16";
  if (withinTol(ratio, 16 / 9)) return "16:9";
  if (withinTol(ratio, 1)) return "1:1";
  if (withinTol(ratio, 4 / 5)) return "4:5";
  return "other";
};

const parseRationalFps = (raw?: string): number | undefined => {
  if (!raw || raw === "0/0") return undefined;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const direct = Number(raw);
  return Number.isFinite(direct) && direct > 0 ? Math.round(direct * 100) / 100 : undefined;
};

/** Pure zero-dependency binary header probe for PNG, JPEG, WebP, and GIF images (DataView universal). */
const asciiAt = (buf: Uint8Array, start: number, len: number): string => {
  let out = "";
  for (let i = 0; i < len; i += 1) out += String.fromCharCode(buf[start + i] ?? 0);
  return out;
};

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
  if (buf.byteLength >= 25 && asciiAt(buf, 0, 4) === "RIFF" && asciiAt(buf, 8, 4) === "WEBP") {
    const chunk = asciiAt(buf, 12, 4);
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

/**
 * Pure parser for ffprobe JSON output:
 * Audio files with embedded album-art (disposition.attached_pic === 1) report hasVideo: false.
 */
export const parseFfprobeJson = (params: {
  readonly index: number;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly rawJson: string;
}): MediaItemProbe => {
  // Unparseable output falls back to basic file metadata.
  const parsed: typeof RawFfprobeJson.Type = Option.getOrElse(decodeFfprobeJson(params.rawJson), () => ({}));
  const streams = parsed.streams ?? [];
  const isImageMime = params.mimeType.startsWith("image/");
  const isAudioMime = params.mimeType.startsWith("audio/");

  const realVideoStream = streams.find(
    (s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1 && !isAudioMime,
  );
  const audioStream = streams.find((s) => s.codec_type === "audio");
  const hasVideo = Boolean(realVideoStream) && !isImageMime;
  const hasAudio = Boolean(audioStream);

  const width = realVideoStream?.width ?? streams.find((s) => typeof s.width === "number")?.width;
  const height = realVideoStream?.height ?? streams.find((s) => typeof s.height === "number")?.height;
  const durNum = Number(parsed.format?.duration);
  const durationSeconds =
    !isImageMime && Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum * 100) / 100 : undefined;
  const brNum = Number(parsed.format?.bit_rate);
  const bitrate = Number.isFinite(brNum) && brNum > 0 ? Math.round(brNum) : undefined;
  const fps = hasVideo
    ? (parseRationalFps(realVideoStream?.avg_frame_rate) ?? parseRationalFps(realVideoStream?.r_frame_rate))
    : undefined;

  const mediaKind: ProbedMediaKind = isImageMime
    ? "image"
    : hasVideo
      ? "video"
      : hasAudio
        ? "audio"
        : params.mimeType.startsWith("text/") || params.mimeType === "application/json"
          ? "document"
          : "other";

  return {
    index: params.index,
    filename: params.filename,
    mediaKind,
    mimeType: params.mimeType,
    sizeBytes: params.sizeBytes,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(width !== undefined && height !== undefined
      ? { aspectRatioCategory: classifyAspectRatio(width, height) }
      : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(fps !== undefined ? { fps } : {}),
    hasVideo,
    hasAudio,
    ...(realVideoStream?.codec_name && hasVideo ? { videoCodec: realVideoStream.codec_name } : {}),
    ...(audioStream?.codec_name ? { audioCodec: audioStream.codec_name } : {}),
    ...(bitrate !== undefined ? { bitrate } : {}),
  };
};

const runFfprobeAsync = (filePath: string): Effect.Effect<string | null> =>
  Effect.callback<string | null>((resume) => {
    const child = execFile(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        resume(Effect.succeed(err ? null : stdout));
      },
    );
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });

const safeStatFileSize = (filePath: string): number | null => {
  try {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
};

const readFileHeaderBytes = (filePath: string, maxBytes: number): Uint8Array | null => {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = new Uint8Array(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return bytesRead > 0 ? buf.subarray(0, bytesRead) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
};

/** Probe a single local file (bounded 64KB image header fast-path, async ffprobe for video/audio, metadata for docs). */
export const probeSingleMediaFile = (filePath: string, index: number): Effect.Effect<MediaItemProbe> =>
  Effect.gen(function* () {
    const filename = basename(filePath);
    const fallbackMime = mimeTypeOf(filePath);
    const sizeBytes = safeStatFileSize(filePath);
    if (sizeBytes === null) {
      return {
        index,
        filename,
        mediaKind: "other" as const,
        mimeType: fallbackMime,
        sizeBytes: 0,
        hasVideo: false,
        hasAudio: false,
      };
    }

    // Bounded 64KB header read for images (zero subprocess overhead & zero full-file RAM spike)
    if (fallbackMime.startsWith("image/") && sizeBytes > 0) {
      const headBuf = readFileHeaderBytes(filePath, Math.min(65_536, sizeBytes));
      const img = headBuf ? probeImageBuffer(headBuf) : null;
      if (img) {
        return {
          index,
          filename,
          mediaKind: "image" as const,
          mimeType: img.mimeType,
          sizeBytes,
          width: img.width,
          height: img.height,
          aspectRatioCategory: classifyAspectRatio(img.width, img.height),
          hasVideo: false,
          hasAudio: false,
        };
      }
    }

    if (fallbackMime.startsWith("text/") || fallbackMime === "application/json") {
      return {
        index,
        filename,
        mediaKind: "document" as const,
        mimeType: fallbackMime,
        sizeBytes,
        hasVideo: false,
        hasAudio: false,
      };
    }

    const rawJson = yield* runFfprobeAsync(filePath);
    if (rawJson) {
      return parseFfprobeJson({ index, filename, sizeBytes, mimeType: fallbackMime, rawJson });
    }
    const fallbackKind: ProbedMediaKind = fallbackMime.startsWith("video/")
      ? "video"
      : fallbackMime.startsWith("image/")
        ? "image"
        : fallbackMime.startsWith("audio/")
          ? "audio"
          : "other";
    return {
      index,
      filename,
      mediaKind: fallbackKind,
      mimeType: fallbackMime,
      sizeBytes,
      hasVideo: fallbackKind === "video",
      hasAudio: fallbackKind === "audio",
    };
  });

/**
 * Array-first generic media prober: operates natively on arrays of 1..N outputs
 * (single video [short.mp4], slideshow/carousel [slide1.png, slide2.png, ...], or mixed outputs).
 */
export const probeMediaItems = (
  filePaths: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<MediaItemProbe>> =>
  Effect.forEach(filePaths, (fp, idx) => probeSingleMediaFile(fp, idx), { concurrency: 4 });

export const summarizeProbedItems = (items: ReadonlyArray<MediaItemProbe>): ProbedArraySummary => ({
  itemCount: items.length,
  totalBytes: items.reduce((acc, it) => acc + it.sizeBytes, 0),
  totalDurationSeconds:
    Math.round(items.reduce((acc, it) => acc + (it.durationSeconds ?? 0), 0) * 100) / 100,
  mediaKinds: Array.from(new Set(items.map((it) => it.mediaKind))),
  aspectRatios: Array.from(
    new Set(
      items
        .map((it) => it.aspectRatioCategory)
        .filter((r) => r !== undefined),
    ),
  ),
  hasAnyVideo: items.some((it) => it.hasVideo),
  hasAnyAudio: items.some((it) => it.hasAudio),
});
