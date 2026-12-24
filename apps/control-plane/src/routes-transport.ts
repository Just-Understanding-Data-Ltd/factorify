/**
 * The endpoints that are transport rather than use cases: the API docs, the live event stream and
 * artifact downloads with HTTP Range. Which artifact bytes may be served is decided in the
 * application (`locateRunArtifact`, `locateComparedFile`); this file only writes them.
 */
import { createReadStream } from "node:fs";
import type { ServerResponse } from "node:http";
import { pipeline, Readable } from "node:stream";
import { ReadableStream as NodeReadableStream } from "node:stream/web";
import { Effect } from "effect";
import {
  type ArtifactSource,
  type ControlPlaneDeps,
  ControlPlaneError,
  type EventBus,
  locateComparedFile,
  locateRunArtifact,
  openR2ObjectStream,
  parseByteRange,
  refuse,
} from "@factorify/application/control-plane";
import { buildOpenApiSpec, renderInteractiveDocsHtml, renderWorkerApiMarkdown } from "./api-docs";
import type { HttpCtx } from "./http-ctx";
import { BASE_SECURITY_HEADERS, safeArtifactHeaders, safeDecodePathSegment, sendJson } from "./http-security";

interface TransportDeps
  extends Pick<ControlPlaneDeps, "dispatch" | "runArtifacts" | "runComparisons" | "runEnrichments" | "runHierarchy" | "artifactsRoot" | "r2Config"> {
  readonly bus: EventBus;
  /** Whether a token admits an operator at this moment. */
  readonly admitsOperator: (authHeader: string | undefined) => boolean;
  /** Open event streams, ended on shutdown. */
  readonly activeSseResponses: Set<ServerResponse>;
}

const sendText = (res: ServerResponse, contentType: string, text: string): void => {
  res.writeHead(200, { ...BASE_SECURITY_HEADERS, "Content-Type": contentType, "Cache-Control": "no-store" });
  res.end(text);
};

/** Sends a body. When either side ends early, so does the other. */
const pipeBody = (res: ServerResponse, stream: Readable): void => {
  // A player that seeks drops its request, often before R2 has answered it.
  if (res.destroyed) stream.destroy();
  else pipeline(stream, res, () => undefined);
};

/** How much may wait for a reader of the live events. One that has stopped reading would have everything that happens kept for it. */
const MAX_UNREAD_BYTES = 8 * 1024 * 1024;

/** Server-sent events: every bus event, with keep-alive pings, until either side closes. */
const streamEvents = (ctx: HttpCtx, deps: TransportDeps): void => {
  ctx.res.writeHead(200, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  if (ctx.req.method === "HEAD") {
    ctx.res.end();
    return;
  }
  deps.activeSseResponses.add(ctx.res);
  let cleaned = false;
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  let unsub: (() => void) | undefined;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (keepAlive) clearInterval(keepAlive);
    if (unsub) unsub();
    deps.activeSseResponses.delete(ctx.res);
  };

  const safeWrite = (chunk: string) => {
    // A token may be revoked while its stream is open.
    if (!cleaned && !deps.admitsOperator(ctx.authHeader)) {
      cleanup();
      ctx.res.end();
      return;
    }
    if (cleaned || ctx.res.destroyed || ctx.res.writableEnded) {
      cleanup();
      return;
    }
    try {
      ctx.res.write(chunk);
      // Whoever reads on finds the stream ended, connects again and asks for what it missed.
      if (ctx.res.writableLength > MAX_UNREAD_BYTES) ctx.res.destroy();
    } catch {
      cleanup();
    }
  };

  safeWrite(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
  unsub = deps.bus.subscribe(
    (ev) => {
      safeWrite(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    },
    () => {
      // Dropped to make room: end the stream so the client reconnects instead of
      // sitting on keep-alive pings with no events.
      cleanup();
      if (!ctx.res.writableEnded) ctx.res.end();
    },
  );
  keepAlive = setInterval(() => safeWrite(": ping\n\n"), 20_000);
  ctx.req.on("close", cleanup);
  ctx.res.on("close", cleanup);
  ctx.res.on("error", cleanup);
};

/** Stream a stored file from local disk or R2 with HTTP Range (206/416) and a strict MIME allowlist. */
export const sendArtifact = (ctx: HttpCtx, mimeType: string, source: ArtifactSource): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const isHead = ctx.req.method === "HEAD";
    const rangeHeader = ctx.req.headers.range;
    const mimeHeaders = safeArtifactHeaders(mimeType);

    if (source.kind === "local") {
      const range = parseByteRange(rangeHeader, source.size);
      if (range.kind === "unsatisfiable") {
        ctx.res.writeHead(416, { ...BASE_SECURITY_HEADERS, "Content-Range": `bytes */${source.size}` });
        ctx.res.end();
        return;
      }
      ctx.res.writeHead(range.kind === "partial" ? 206 : 200, {
        ...mimeHeaders,
        ...(range.kind === "partial"
          ? {
              "Content-Length": String(range.end - range.start + 1),
              "Content-Range": `bytes ${range.start}-${range.end}/${source.size}`,
            }
          : { "Content-Length": String(source.size) }),
        "Accept-Ranges": "bytes",
      });
      if (isHead) {
        ctx.res.end();
        return;
      }
      pipeBody(
        ctx.res,
        range.kind === "partial"
          ? createReadStream(source.path, { start: range.start, end: range.end })
          : createReadStream(source.path),
      );
      return;
    }

    if (source.kind === "r2") {
      const upstream = yield* openR2ObjectStream({
        cfg: source.cfg,
        key: source.key,
        method: isHead ? "HEAD" : "GET",
        ...(rangeHeader !== undefined ? { rangeHeader } : {}),
      }).pipe(Effect.mapError((e) => refuse("external_error", e.message)));
      if (upstream.status !== 200 && upstream.status !== 206) {
        void upstream.body?.cancel().catch(() => undefined);
        // A seek past the end is the player's to handle; only a missing object is a 404, and
        // R2 auth or availability errors are server-side failures.
        if (upstream.status === 416) {
          ctx.res.writeHead(416, {
            ...BASE_SECURITY_HEADERS,
            ...(upstream.contentRange ? { "Content-Range": upstream.contentRange } : {}),
          });
          ctx.res.end();
          return;
        }
        return yield* refuse(upstream.status === 404 ? "not_found" : "external_error", `R2 object returned HTTP ${upstream.status}`);
      }
      ctx.res.writeHead(upstream.status, {
        ...mimeHeaders,
        "Accept-Ranges": "bytes",
        ...(upstream.contentLength ? { "Content-Length": upstream.contentLength } : {}),
        ...(upstream.contentRange ? { "Content-Range": upstream.contentRange } : {}),
      });
      // fetch's body is Node's web stream at run time; the check proves it to the type checker.
      if (isHead || !(upstream.body instanceof NodeReadableStream)) {
        void upstream.body?.cancel().catch(() => undefined);
        ctx.res.end();
        return;
      }
      pipeBody(ctx.res, Readable.fromWeb(upstream.body));
      return;
    }

    sendJson(ctx.res, 200, { artifact: source.artifact });
  });

export const handleTransportRoute = (ctx: HttpCtx, deps: TransportDeps): Effect.Effect<boolean, ControlPlaneError> =>
  Effect.gen(function* () {
    const { method, pathname } = ctx;
    if (method === "GET" && pathname === "/v1/openapi.json") {
      sendJson(ctx.res, 200, buildOpenApiSpec());
      return true;
    }
    if (method === "GET" && (pathname === "/v1/docs" || pathname === "/v1/docs/")) {
      sendText(ctx.res, "text/html; charset=utf-8", renderInteractiveDocsHtml());
      return true;
    }
    if (method === "GET" && pathname === "/v1/docs/worker-api.md") {
      sendText(ctx.res, "text/markdown; charset=utf-8", renderWorkerApiMarkdown());
      return true;
    }
    if (method === "GET" && pathname === "/v1/events") {
      streamEvents(ctx, deps);
      return true;
    }
    const artifactMatch = /^\/v1\/artifacts\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === "GET" && artifactMatch) {
      const runId = yield* safeDecodePathSegment(artifactMatch[1] ?? "", "runId");
      const filename = yield* safeDecodePathSegment(artifactMatch[2] ?? "", "filename");
      const { mimeType, source } = yield* locateRunArtifact(deps, runId, filename);
      yield* sendArtifact(ctx, mimeType, source);
      return true;
    }
    const comparedMatch = /^\/v1\/comparisons\/([^/]+)\/files\/([ab])\/(\d{1,6})$/.exec(pathname);
    if (method === "GET" && comparedMatch) {
      const comparisonId = yield* safeDecodePathSegment(comparedMatch[1] ?? "", "comparisonId");
      const { mimeType, source } = yield* locateComparedFile(deps, { comparisonId, side: comparedMatch[2] === "a" ? "a" : "b", n: Number(comparedMatch[3]) });
      yield* sendArtifact(ctx, mimeType, source);
      return true;
    }
    return false;
  });
