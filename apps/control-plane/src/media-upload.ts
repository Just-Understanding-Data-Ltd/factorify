const textDecoder = new TextDecoder();
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join, resolve, sep } from "node:path";
import { Effect } from "effect";
import {
  ControlPlaneError,
  type ControlPlaneDeps,
  putR2Buffer,
  type R2S3Config,
  uploadRunAttachment,
} from "@tx-agent-kit/application/control-plane";
import { safeDecodePathSegment } from "./http-security";
import { type HttpCtx, sendJson } from "./http-ctx";

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

const normalizeMime = (raw: string | undefined): string =>
  (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

export const detectMagicMime = (buf: Buffer): string | null => {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    textDecoder.decode(buf.subarray(0, 4)) === "RIFF" &&
    textDecoder.decode(buf.subarray(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 12 && textDecoder.decode(buf.subarray(4, 8)) === "ftyp") {
    return "video/mp4";
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return "video/webm";
  }
  return null;
};

const sanitizeFilename = (raw: string | undefined, mimeType: string): string => {
  const ext = EXT_BY_MIME[mimeType] ?? ".bin";
  const base = (raw ?? "attachment").trim();
  if (!base || base.includes("/") || base.includes("\\") || base.includes("..")) {
    return `attachment${ext}`;
  }
  const stem = base.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "attachment";
  return `${stem}${ext}`;
};

const extractMultipartFile = (
  rawBuf: Buffer,
  contentType: string,
): { readonly data: Buffer; readonly mimeType: string; readonly filename: string } | null => {
  const bMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = bMatch?.[1] ?? bMatch?.[2];
  if (!boundary) return null;
  const delim = Buffer.from(`--${boundary}`);
  const firstIdx = rawBuf.indexOf(delim);
  if (firstIdx < 0) return null;

  let cursor = firstIdx + delim.length;
  while (cursor < rawBuf.length) {
    if (rawBuf[cursor] === 0x2d && rawBuf[cursor + 1] === 0x2d) break;
    if (rawBuf[cursor] === 0x0d && rawBuf[cursor + 1] === 0x0a) cursor += 2;
    const headerEnd = rawBuf.indexOf(Buffer.from("\r\n\r\n"), cursor);
    if (headerEnd < 0) break;
    const headerText = textDecoder.decode(rawBuf.subarray(cursor, headerEnd));
    const bodyStart = headerEnd + 4;
    const nextDelim = rawBuf.indexOf(delim, bodyStart);
    if (nextDelim < 0) break;
    const bodyEnd =
      nextDelim >= 2 && rawBuf[nextDelim - 2] === 0x0d && rawBuf[nextDelim - 1] === 0x0a
        ? nextDelim - 2
        : nextDelim;

    const filename = /filename="([^"]+)"/i.exec(headerText)?.[1];
    const ctMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
    if (filename) {
      return {
        data: rawBuf.subarray(bodyStart, bodyEnd),
        mimeType: normalizeMime(ctMatch?.[1]),
        filename,
      };
    }
    cursor = nextDelim + delim.length;
  }
  return null;
};

const readRawStream = (req: IncomingMessage, maxBytes: number): Effect.Effect<Buffer, ControlPlaneError> =>
  Effect.callback<Buffer, ControlPlaneError>((resume) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        settled = true;
        req.destroy();
        resume(
          Effect.fail(
            new ControlPlaneError({
              code: "bad_request",
              message: `Attachment exceeds maximum allowed size (${maxBytes} bytes)`,
            }),
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resume(Effect.succeed(Buffer.concat(chunks)));
      }
    });
    req.on("error", () => {
      if (!settled) {
        settled = true;
        resume(new ControlPlaneError({ code: "bad_request", message: "Attachment upload stream aborted" }));
      }
    });
  });

export interface UploadedAttachment {
  readonly artifactId: string;
  readonly runId: string;
  readonly filename: string;
  readonly originalFilename: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly backend: "cloudflare-r2" | "local-fs";
  readonly storageKey: string;
  readonly uri: string;
  readonly mediaUrl: string;
}

export const receiveAndStoreAttachment = (params: {
  readonly req: IncomingMessage;
  readonly runId: string;
  readonly queryFilename?: string;
  readonly artifactsRoot: string;
  readonly r2Config?: R2S3Config;
}): Effect.Effect<UploadedAttachment, ControlPlaneError> =>
  Effect.gen(function* () {
    const contentType = String(params.req.headers["content-type"] ?? "");
    const baseMime = normalizeMime(contentType);
    const isMultipart = baseMime === "multipart/form-data";
    const initialMax = isMultipart
      ? MAX_VIDEO_BYTES + 64 * 1024
      : baseMime.startsWith("video/")
        ? MAX_VIDEO_BYTES
        : MAX_IMAGE_BYTES;

    if (!isMultipart && !EXT_BY_MIME[baseMime]) {
      return yield* new ControlPlaneError({
        code: "bad_request",
        message: `Unsupported attachment Content-Type "${baseMime || "missing"}". Allowed: image/png, image/jpeg, image/webp, video/mp4, video/webm, or multipart/form-data`,
      });
    }

    const rawBuf = yield* readRawStream(params.req, initialMax);
    let data = rawBuf;
    let declaredMime = baseMime;
    let originalFilename =
      params.queryFilename ??
      (typeof params.req.headers["x-filename"] === "string" ? params.req.headers["x-filename"] : undefined) ??
      "attachment";

    if (isMultipart) {
      const part = extractMultipartFile(rawBuf, contentType);
      if (!part) {
        return yield* new ControlPlaneError({
          code: "bad_request",
          message: "Multipart upload must include a file field with filename",
        });
      }
      data = part.data;
      declaredMime = part.mimeType;
      originalFilename = part.filename;
    }

    if (data.byteLength === 0) {
      return yield* new ControlPlaneError({ code: "bad_request", message: "Attachment file is empty" });
    }
    if (!EXT_BY_MIME[declaredMime]) {
      return yield* new ControlPlaneError({
        code: "bad_request",
        message: `Unsupported attachment MIME type "${declaredMime}"`,
      });
    }
    const maxForMime = declaredMime.startsWith("video/") ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    if (data.byteLength > maxForMime) {
      return yield* new ControlPlaneError({
        code: "bad_request",
        message: `Attachment exceeds size cap (${maxForMime} bytes for ${declaredMime})`,
      });
    }

    const detected = detectMagicMime(data);
    if (!detected || detected !== declaredMime) {
      return yield* new ControlPlaneError({
        code: "bad_request",
        message: `Attachment bytes (${detected ?? "unknown"}) do not match declared Content-Type (${declaredMime})`,
      });
    }

    const safeOriginal = sanitizeFilename(originalFilename, declaredMime);
    const idSuffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const storedFilename = `att_${idSuffix}-${safeOriginal}`;
    const sha256 = createHash("sha256").update(data).digest("hex");
    const artifactId = `art_${idSuffix}`;
    const mediaUrl = `/v1/artifacts/${encodeURIComponent(params.runId)}/${encodeURIComponent(storedFilename)}`;

    if (params.r2Config) {
      const storageKey = `runs/${params.runId}/attachments/${storedFilename}`;
      yield* putR2Buffer({
        cfg: params.r2Config,
        key: storageKey,
        body: data,
        contentType: declaredMime,
      }).pipe(
        Effect.mapError(
          (e) =>
            new ControlPlaneError({
              code: "external_error",
              message: `Failed to upload attachment to R2: ${e.message}`,
            }),
        ),
      );
      return {
        artifactId,
        runId: params.runId,
        filename: storedFilename,
        originalFilename: safeOriginal,
        mimeType: declaredMime,
        bytes: data.byteLength,
        sha256,
        backend: "cloudflare-r2",
        storageKey,
        uri: `r2://${params.r2Config.bucket}/${storageKey}`,
        mediaUrl,
      };
    }

    const runDir = resolve(params.artifactsRoot, params.runId, "attachments");
    const realRoot = yield* Effect.try({
      try: () => {
        if (!existsSync(params.artifactsRoot)) mkdirSync(params.artifactsRoot, { recursive: true });
        return realpathSync(params.artifactsRoot);
      },
      catch: () => new ControlPlaneError({ code: "external_error", message: "Unable to initialize attachments root" }),
    });
    const targetPath = yield* Effect.try({
      try: () => {
        mkdirSync(runDir, { recursive: true });
        const realRunDir = realpathSync(runDir);
        if (!realRunDir.startsWith(`${realRoot}${sep}`)) {
          return null;
        }
        const outFile = join(realRunDir, storedFilename);
        writeFileSync(outFile, data);
        return outFile;
      },
      catch: () => new ControlPlaneError({ code: "external_error", message: "Failed to persist attachment" }),
    });
    if (!targetPath) {
      return yield* new ControlPlaneError({ code: "bad_request", message: "Invalid runId path for attachment" });
    }

    return {
      artifactId,
      runId: params.runId,
      filename: storedFilename,
      originalFilename: safeOriginal,
      mimeType: declaredMime,
      bytes: data.byteLength,
      sha256,
      backend: "local-fs",
      storageKey: `${params.runId}/attachments/${storedFilename}`,
      uri: `file://${targetPath}`,
      mediaUrl,
    };
  });

const RUN_ATTACHMENTS_PATH = /^\/v1\/runs\/([^/]+)\/attachments$/;

/**
 * POST /v1/runs/:runId/attachments streams a binary body, so it cannot go through the JSON
 * use-case adapter: this stores the file and `uploadRunAttachment` checks the run and records it.
 */
export const handleRunAttachmentUpload = (
  ctx: HttpCtx,
  deps: Pick<ControlPlaneDeps, "execRepo" | "runArtifacts" | "instrumentation" | "artifactsRoot" | "r2Config">,
): Effect.Effect<boolean, ControlPlaneError> =>
  Effect.gen(function* () {
    if (ctx.method !== "POST") return false;
    const rawRunId = RUN_ATTACHMENTS_PATH.exec(ctx.pathname)?.[1];
    if (rawRunId === undefined) return false;
    const runId = yield* safeDecodePathSegment(rawRunId, "runId");
    const queryFilename = ctx.query.get("filename");
    const result = yield* uploadRunAttachment(
      deps,
      runId,
      receiveAndStoreAttachment({
        req: ctx.req,
        runId,
        ...(queryFilename ? { queryFilename } : {}),
        artifactsRoot: deps.artifactsRoot,
        ...(deps.r2Config ? { r2Config: deps.r2Config } : {}),
      }),
    );
    sendJson(ctx.res, 201, result);
    return true;
  });
