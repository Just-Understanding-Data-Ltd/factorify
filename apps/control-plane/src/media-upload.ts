import type { IncomingMessage } from "node:http";
import { Effect } from "effect";
import { ATTACHMENT_ENDINGS, type ControlPlaneError, refuse, uploadRunAttachment } from "@factorify/application/control-plane";
import { safeDecodePathSegment, sendJson } from "./http-security";
import type { HttpCtx } from "./http-ctx";
import { collectBody } from "./request-body";

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

/** The type of a file by its first bytes. */
const detectMagicMime = (body: Buffer): string | undefined => {
  const hex = body.toString("hex", 0, 8);
  const text = body.toString("latin1", 0, 12);
  if (hex === "89504e470d0a1a0a") return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (/^RIFF.{4}WEBP$/s.test(text)) return "image/webp";
  if (/^.{4}ftyp.{4}$/s.test(text)) return "video/mp4";
  return hex.startsWith("1a45dfa3") ? "video/webm" : undefined;
};

const sanitizeFilename = (raw: string | null, ending: string): string => {
  const base = raw?.trim() ?? "";
  if (!base || base.includes("/") || base.includes("\\") || base.includes("..")) return `attachment${ending}`;
  return `${base.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "attachment"}${ending}`;
};

const readAttachment = (req: IncomingMessage, filename: string | null) =>
  Effect.gen(function* () {
    const mimeType = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "";
    const ending = ATTACHMENT_ENDINGS.get(mimeType);
    if (ending === undefined) {
      return yield* refuse("bad_request", `Unsupported attachment Content-Type "${mimeType || "missing"}". Allowed: ${[...ATTACHMENT_ENDINGS.keys()].join(", ")}`);
    }
    const maxBytes = mimeType.startsWith("video/") ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    const body = yield* collectBody(req, {
      maxBytes,
      tooLarge: refuse("payload_too_large", `Attachment exceeds ${maxBytes} bytes, the limit for ${mimeType}`),
      aborted: "Attachment upload stream aborted",
    });
    if (body.byteLength === 0) return yield* refuse("bad_request", "Attachment file is empty");
    const detected = detectMagicMime(body);
    if (detected !== mimeType) {
      return yield* refuse("bad_request", `Attachment bytes (${detected ?? "unknown"}) do not match declared Content-Type (${mimeType})`);
    }
    return { originalFilename: sanitizeFilename(filename, ending), mimeType, body };
  });

const RUN_ATTACHMENTS_PATH = /^\/v1\/runs\/([^/]+)\/attachments$/;

/** Whether the body is a file, whose type says how large it may be. */
export const isRunAttachmentUpload = (method: string, pathname: string): boolean => method === "POST" && RUN_ATTACHMENTS_PATH.test(pathname);

/** POST /v1/runs/:runId/attachments, whose body is a file and so cannot go through the JSON use-case adapter. */
export const handleRunAttachmentUpload = (
  ctx: HttpCtx,
  deps: Parameters<typeof uploadRunAttachment>[0],
): Effect.Effect<boolean, ControlPlaneError> =>
  Effect.gen(function* () {
    if (ctx.method !== "POST") return false;
    const rawRunId = RUN_ATTACHMENTS_PATH.exec(ctx.pathname)?.[1];
    if (rawRunId === undefined) return false;
    const runId = yield* safeDecodePathSegment(rawRunId, "runId");
    sendJson(ctx.res, 201, yield* uploadRunAttachment(deps, runId, readAttachment(ctx.req, ctx.query.get("filename"))));
    return true;
  });
