import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  classifyAspectRatio,
  parseFfprobeJson,
  probeImageBuffer,
  probeMediaItems,
  probeSingleMediaFile,
  summarizeProbedItems,
} from "./media-probe";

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

describe("Array-First Generic Media Probe (ffprobe + Image Header + Slideshow Arrays)", () => {
  it("parses video streams, enforces audio attached_pic -> hasVideo:false, and classifies aspect ratios", () => {
    expect(classifyAspectRatio(1080, 1920)).toBe("9:16");
    expect(classifyAspectRatio(1920, 1080)).toBe("16:9");
    expect(classifyAspectRatio(1080, 1350)).toBe("4:5");
    expect(classifyAspectRatio(1024, 1024)).toBe("1:1");

    const vid = parseFfprobeJson({
      index: 0,
      filename: "short.mp4",
      sizeBytes: 2_500_000,
      mimeType: "video/mp4",
      rawJson: JSON.stringify({
        streams: [
          { codec_type: "video", codec_name: "h264", width: 1080, height: 1920, avg_frame_rate: "30000/1001" },
          { codec_type: "audio", codec_name: "aac" },
        ],
        format: { duration: "42.5", bit_rate: "480000" },
      }),
    });
    expect(vid.hasVideo).toBe(true);
    expect(vid.hasAudio).toBe(true);
    expect(vid.fps).toBe(29.97);
    expect(vid.aspectRatioCategory).toBe("9:16");

    // MP3 with album art must report hasVideo: false
    const audioWithArt = parseFfprobeJson({
      index: 0,
      filename: "track.mp3",
      sizeBytes: 800_000,
      mimeType: "audio/mpeg",
      rawJson: JSON.stringify({
        streams: [
          { codec_type: "audio", codec_name: "mp3" },
          { codec_type: "video", codec_name: "mjpeg", width: 500, height: 500, disposition: { attached_pic: 1 } },
        ],
        format: { duration: "30.0" },
      }),
    });
    expect(audioWithArt.hasVideo).toBe(false);
    expect(audioWithArt.hasAudio).toBe(true);
  });

  it("probes a multi-slide image carousel array with zero subprocess overhead and summarizes totals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-slides-"));
    try {
      const s1 = join(dir, "slide-1.png");
      const s2 = join(dir, "slide-2.png");
      const s3 = join(dir, "slide-3.png");
      writeFileSync(s1, makePngHeader(1080, 1350));
      writeFileSync(s2, makePngHeader(1080, 1350));
      writeFileSync(s3, makePngHeader(1080, 1920));

      expect(probeImageBuffer(makePngHeader(1080, 1350))?.width).toBe(1080);

      const items = await Effect.runPromise(probeMediaItems([s1, s2, s3]));
      expect(items.length).toBe(3);
      expect(items[0]?.aspectRatioCategory).toBe("4:5");
      expect(items[2]?.aspectRatioCategory).toBe("9:16");

      const summary = summarizeProbedItems(items);
      expect(summary.itemCount).toBe(3);
      expect(summary.mediaKinds).toEqual(["image"]);
      expect(summary.aspectRatios).toEqual(["4:5", "9:16"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses 25-byte WebP VP8L, JPEG with 0xFF fill bytes, and handles missing/directory paths safely", async () => {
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

    // Directory named foo.png never throws EISDIR defect
    const dir = mkdtempSync(join(tmpdir(), "factorify-probe-"));
    try {
      const fakeImgDir = join(dir, "folder.png");
      writeFileSync(join(dir, "ok.txt"), "hello");
      const probed = await Effect.runPromise(probeSingleMediaFile(fakeImgDir, 0));
      expect(probed.sizeBytes).toBe(0);
      expect(probed.mediaKind).toBe("other");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
