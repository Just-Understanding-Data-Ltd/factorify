import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Cause, Effect, Option } from "effect";
import { type ControlPlaneError, refuse } from "@factorify/application/control-plane";

export const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

/** Text as it may stand in a page, also within an attribute. */
export const escapeHtml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

/** What a browser may show. A drawing could hold a script, and none runs under the policy it is served with. */
const INLINE_MIME_ALLOWLIST = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
  "audio/ogg",
  "audio/flac",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/avif",
  "image/gif",
  "image/svg+xml",
  "text/plain",
  "application/json",
]);

export const safeArtifactHeaders = (mimeType: string): Readonly<Record<string, string>> => {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (INLINE_MIME_ALLOWLIST.has(normalized)) {
    return {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": normalized === "text/plain" ? "text/plain; charset=utf-8" : normalized,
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
      refuse("bad_request", `Malformed URL encoding in ${label}`),
  });

/** Whether a host name is one of FACTORIFY_ALLOWED_HOSTS. */
export const isAllowedHost = (name: string, allowed: ReadonlyArray<string>): boolean =>
  allowed.some((entry) => entry.trim().toLowerCase() === name);

/** The control plane's tokens. Without an operator token, being able to reach it is what admits an operator. */
export interface ControlPlaneTokens {
  readonly worker?: string | undefined;
  readonly operator?: string | undefined;
  /** The role of the active service account a token belongs to. It fails when the accounts cannot be read. */
  readonly accountRole: (token: string) => Effect.Effect<Role | undefined, ControlPlaneError>;
}

type Role = "operator" | "worker";

const sameSecret = (actual: string, expected: string): boolean =>
  timingSafeEqual(createHash("sha256").update(actual).digest(), createHash("sha256").update(expected).digest());

/** The token of a request: its Bearer token, or its HTTP Basic password. */
const presentedToken = (authHeader: string | undefined): string | undefined => {
  if (authHeader === undefined) return undefined;
  const [, scheme, value] = /^(Basic|Bearer) (\S+)$/i.exec(authHeader) ?? [];
  if (scheme === undefined || value === undefined) return undefined;
  if (scheme.toLowerCase() === "bearer") return value;
  const credentials = Buffer.from(value, "base64").toString("utf8");
  return credentials.slice(credentials.indexOf(":") + 1);
};

/**
 * Whether a request carries the shared token of one of these roles, or a service account's: as a Bearer token (the
 * CLI, MCP clients), or as the password of HTTP Basic sign-in under any name. A browser asks for that itself and
 * then sends it with the page, its requests, the live event stream and media.
 */
const isFrom = (roles: ReadonlyArray<Role>, authHeader: string | undefined, tokens: ControlPlaneTokens): Effect.Effect<boolean, ControlPlaneError> => {
  const token = presentedToken(authHeader);
  if (token === undefined) return Effect.succeed(false);
  const shared = roles.map((role) => tokens[role]);
  if (shared.some((secret) => secret !== undefined && sameSecret(token, secret))) return Effect.succeed(true);
  return Effect.map(tokens.accountRole(token), (role) => role !== undefined && roles.includes(role));
};

const admit = (admitted: Effect.Effect<boolean, ControlPlaneError>, otherwise: string): Effect.Effect<void, ControlPlaneError> =>
  Effect.flatMap(admitted, (yes) => (yes ? Effect.void : Effect.fail(refuse("unauthorized", otherwise))));

/** Admit an operator. Without a shared operator token everyone is one. */
export const verifyOperator = (authHeader: string | undefined, tokens: ControlPlaneTokens): Effect.Effect<void, ControlPlaneError> =>
  tokens.operator === undefined ? Effect.void : admit(isFrom(["operator"], authHeader, tokens), "Operator token required");

/** Admit an operator or a worker. Without a shared operator token everyone is an operator. */
export const verifyOperatorOrWorker = (authHeader: string | undefined, tokens: ControlPlaneTokens): Effect.Effect<void, ControlPlaneError> =>
  tokens.operator === undefined ? Effect.void : admit(isFrom(["operator", "worker"], authHeader, tokens), "Operator token required");

/** Admit a worker, by the shared token or a service account's. Without a shared token anyone may act as one. */
export const verifyWorker = (authHeader: string | undefined, tokens: ControlPlaneTokens): Effect.Effect<void, ControlPlaneError> =>
  tokens.worker ? admit(isFrom(["worker"], authHeader, tokens), "Missing or invalid worker Bearer token") : Effect.void;

/**
 * Refuse a change that a browser asks for on behalf of a page from elsewhere: it adds the sign-in it keeps to
 * those as well. It says whose page asked in Sec-Fetch-Site, which no page can set, but only to https and loopback
 * addresses. To any other it says just the page's Origin, which has to be the address in Host, or one of
 * `allowedHosts` where a proxy changed that. A program says neither, and has no sign-in that a page could use.
 */
export const checkCrossSiteCsrf = (req: IncomingMessage, allowedHosts: ReadonlyArray<string>): Effect.Effect<void, ControlPlaneError> => {
  const { "sec-fetch-site": fetchSite, origin, host = "" } = req.headers;
  if (fetchSite === "same-origin") return Effect.void;
  // "none" is what the person did themselves, such as typing the address.
  if (fetchSite !== undefined && fetchSite !== "none") {
    return Effect.fail(refuse("unauthorized", "Cross-site state-mutating request rejected"));
  }
  if (origin === undefined) return Effect.void;
  const page = URL.canParse(origin) ? new URL(origin) : undefined;
  if (page !== undefined) {
    // Read as an address of the page's own kind, so that a proxy may name a port that goes without saying, such as 80.
    const here = `${page.protocol}//${host}`;
    if ((URL.canParse(here) && new URL(here).host === page.host) || isAllowedHost(page.hostname, allowedHosts)) return Effect.void;
  }
  return Effect.fail(
    refuse(
      "unauthorized",
      `Refused a change from a page at ${origin}, because this control plane was reached as ${host}. If you opened the workbench there through a proxy, have the proxy keep the Host header, or add the name to FACTORIFY_ALLOWED_HOSTS.`,
    ),
  );
};

export const sendJson = (res: ServerResponse, status: number, body: object) => {
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
};

const STATUS_OF: Readonly<Record<ControlPlaneError["code"], number>> = {
  bad_request: 400,
  unauthorized: 401,
  budget_exceeded: 402,
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  db_error: 500,
  external_error: 500,
};

/** How a control-plane failure answers: its status, and a body that never leaks database detail. */
export const errorResponse = (
  err: ControlPlaneError,
): {
  readonly status: number;
  readonly body: { readonly error: string; readonly code: ControlPlaneError["code"]; readonly details?: NonNullable<ControlPlaneError["details"]> };
} => ({
  status: STATUS_OF[err.code],
  body: { error: err.code === "db_error" ? "Internal database error" : err.message, code: err.code, ...(err.details === undefined ? {} : { details: err.details }) },
});

/** Logs why a request failed on the server's side, which its answer does not tell. */
export const logServerError = (cause: Cause.Cause<ControlPlaneError>): Effect.Effect<void> =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => Effect.logError(`Unhandled control-plane error: ${String(Cause.squash(cause))}`),
    onSome: (err) => (errorResponse(err).status >= 500 ? Effect.logError(`${err.code}: ${err.message}`) : Effect.void),
  });
