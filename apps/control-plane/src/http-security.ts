import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import { ControlPlaneError } from "@tx-agent-kit/application/control-plane";

export const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

const INLINE_MIME_ALLOWLIST = new Set([
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "image/png",
  "image/jpeg",
  "image/webp",
  "text/plain",
  "application/json",
]);

export const safeArtifactHeaders = (mimeType: string): Readonly<Record<string, string>> => {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (INLINE_MIME_ALLOWLIST.has(normalized)) {
    return {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": normalized,
      "Content-Security-Policy": "sandbox; default-src 'none'; media-src 'self'; img-src 'self'",
    };
  }
  return {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "application/octet-stream",
    "Content-Disposition": "attachment",
    "Content-Security-Policy": "sandbox; default-src 'none'",
  };
};

export const safeDecodePathSegment = (raw: string, label: string): Effect.Effect<string, ControlPlaneError> =>
  Effect.try({
    try: () => decodeURIComponent(raw),
    catch: () =>
      new ControlPlaneError({
        code: "bad_request",
        message: `Malformed URL encoding in ${label}`,
      }),
  });

export const verifyBearerTokenConstantTime = (
  authHeader: string | undefined,
  expectedToken?: string,
): Effect.Effect<void, ControlPlaneError> => {
  if (!expectedToken) return Effect.void;
  const actual = createHash("sha256").update(authHeader ?? "").digest();
  const expected = createHash("sha256").update(`Bearer ${expectedToken}`).digest();
  if (timingSafeEqual(actual, expected)) return Effect.void;
  return Effect.fail(
    new ControlPlaneError({
      code: "unauthorized",
      message: "Missing or invalid worker Bearer token",
    }),
  );
};

export const checkCrossSiteCsrf = (req: IncomingMessage): Effect.Effect<void, ControlPlaneError> => {
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite === "cross-site") {
    return Effect.fail(
      new ControlPlaneError({
        code: "unauthorized",
        message: "Cross-site state-mutating request rejected",
      }),
    );
  }
  return Effect.void;
};

export const sendJsonWithSecurity = (res: ServerResponse, status: number, body: object) => {
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
};

/** How a control-plane failure answers: its status, and a body that never leaks database detail. */
export const errorResponse = (
  err: ControlPlaneError,
): { readonly status: number; readonly body: { readonly error: string; readonly code: ControlPlaneError["code"] } } => ({
  status:
    err.code === "bad_request"
      ? 400
      : err.code === "unauthorized"
        ? 401
        : err.code === "not_found"
          ? 404
          : err.code === "conflict"
            ? 409
            : err.code === "payload_too_large"
              ? 413
              : 500,
  body: { error: err.code === "db_error" ? "Internal database error" : err.message, code: err.code },
});
