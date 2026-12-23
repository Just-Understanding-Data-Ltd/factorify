import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join, resolve, sep } from "node:path";
import { Effect } from "effect";
import {
  type ControlPlaneDeps,
  type ControlPlaneError,
  putR2Buffer,
  type R2S3Config,
  refuse,
  uploadRunAttachment,
} from "@factorify/application/control-plane";
import { safeDecodePathSegment, sendJson } from "./http-security";
import type { HttpCtx } from "./http-ctx";
import { collectBody } from "./request-body";

const textDecoder = new TextDecoder();

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

const detectMagicMime = (buf: Buffer): string | null => {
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

interface UploadedAttachment {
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

const receiveAndStoreAttachment = (params: {
  readonly req: IncomingMessage;
  readonly runId: string;
  readonly queryFilename?: string;
  readonly artifactsRoot: string;
  readonly r2Config?: R2S3Config;
}): Effect.Effect<UploadedAttachment, ControlPlaneError> =>
  Effect.gen(function* () {
    const mimeType = params.req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!EXT_BY_MIME[mimeType]) {
      return yield* refuse("bad_request", `Unsupported attachment Content-Type "${mimeType || "missing"}". Allowed: ${Object.keys(EXT_BY_MIME).join(", ")}`);
    }
    const maxBytes = mimeType.startsWith("video/") ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    const data = yield* collectBody(params.req, {
      maxBytes,
      tooLarge: refuse("payload_too_large", `Attachment exceeds ${maxBytes} bytes, the limit for ${mimeType}`),
      aborted: "Attachment upload stream aborted",
    });
    if (data.byteLength === 0) {
      return yield* refuse("bad_request", "Attachment file is empty");
    }

    const detected = detectMagicMime(data);
    if (!detected || detected !== mimeType) {
      return yield* refuse("bad_request", `Attachment bytes (${detected ?? "unknown"}) do not match declared Content-Type (${mimeType})`);
    }

    const safeOriginal = sanitizeFilename(params.queryFilename, mimeType);
    const idSuffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const storedFilename = `att_${idSuffix}-${safeOriginal}`;
    const stored = (where: Pick<UploadedAttachment, "backend" | "storageKey" | "uri">): UploadedAttachment => ({
      artifactId: `art_${idSuffix}`,
      runId: params.runId,
      filename: storedFilename,
      originalFilename: safeOriginal,
      mimeType,
      bytes: data.byteLength,
      sha256: createHash("sha256").update(data).digest("hex"),
      ...where,
      mediaUrl: `/v1/artifacts/${encodeURIComponent(params.runId)}/${encodeURIComponent(storedFilename)}`,
    });

    if (params.r2Config) {
      const storageKey = `runs/${params.runId}/attachments/${storedFilename}`;
      yield* putR2Buffer({
        cfg: params.r2Config,
        key: storageKey,
        body: data,
        contentType: mimeType,
      }).pipe(
        Effect.mapError((e) => refuse("external_error", `Failed to upload attachment to R2: ${e.message}`)),
      );
      return stored({ backend: "cloudflare-r2", storageKey, uri: `r2://${params.r2Config.bucket}/${storageKey}` });
    }

    const runDir = resolve(params.artifactsRoot, params.runId, "attachments");
    const realRoot = yield* Effect.try({
      try: () => {
        if (!existsSync(params.artifactsRoot)) mkdirSync(params.artifactsRoot, { recursive: true });
        return realpathSync(params.artifactsRoot);
      },
      catch: () => refuse("external_error", "Unable to initialize attachments root"),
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
      catch: () => refuse("external_error", "Failed to persist attachment"),
    });
    if (!targetPath) {
      return yield* refuse("bad_request", "Invalid runId path for attachment");
    }

    return stored({ backend: "local-fs", storageKey: `${params.runId}/attachments/${storedFilename}`, uri: `file://${targetPath}` });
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
