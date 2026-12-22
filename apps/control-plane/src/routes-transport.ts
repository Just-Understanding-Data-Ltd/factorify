/**
 * The endpoints that are transport rather than use cases: the API docs, the live event stream and
 * artifact downloads with HTTP Range. Which artifact bytes may be served is decided in the
 * application (`locateRunArtifact`); this file only writes them.
 */
import { createReadStream } from "node:fs";
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { ReadableStream as NodeReadableStream } from "node:stream/web";
import { Effect } from "effect";
import {
  type ControlPlaneDeps,
  ControlPlaneError,
  type EventBus,
  locateRunArtifact,
  openR2ObjectStream,
  parseByteRange,
} from "@tx-agent-kit/application/control-plane";
import { buildOpenApiSpec, renderInteractiveDocsHtml, renderWorkerApiMarkdown } from "./api-docs";
import { type HttpCtx, sendJson } from "./http-ctx";
import { BASE_SECURITY_HEADERS, safeArtifactHeaders, safeDecodePathSegment } from "./http-security";

export interface TransportDeps
  extends Pick<ControlPlaneDeps, "execRepo" | "runArtifacts" | "enrichmentRepo" | "runHierarchy" | "artifactsRoot" | "r2Config"> {
  readonly bus: EventBus;
  /** Open event streams, ended on shutdown. */
  readonly activeSseResponses: Set<ServerResponse>;
}

const sendText = (res: ServerResponse, contentType: string, text: string): void => {
  res.writeHead(200, { ...BASE_SECURITY_HEADERS, "Content-Type": contentType, "Cache-Control": "no-store" });
  res.end(text);
};

/** Pipe a body stream to the response; a read error after the headers aborts the response. */
const pipeBody = (res: ServerResponse, stream: Readable): void => {
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(502, BASE_SECURITY_HEADERS);
    res.destroy();
  });
  res.on("close", () => stream.destroy());
  stream.pipe(res);
};

/** Server-sent events: every bus event, with keep-alive pings, until either side closes. */
const streamEvents = (ctx: HttpCtx, deps: TransportDeps): void => {
  ctx.res.writeHead(200, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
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
    if (cleaned || ctx.res.destroyed || ctx.res.writableEnded) {
      cleanup();
      return;
    }
    try {
      ctx.res.write(chunk);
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

/** Stream a run artifact from local disk or R2 with HTTP Range (206/416) and a strict MIME allowlist. */
const serveArtifact = (
  ctx: HttpCtx,
  deps: TransportDeps,
  rawRunId: string,
  rawFilename: string,
): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const runId = yield* safeDecodePathSegment(rawRunId, "runId");
    const filename = yield* safeDecodePathSegment(rawFilename, "filename");
    const { mimeType, source } = yield* locateRunArtifact(deps, runId, filename);
    const isHead = ctx.method === "HEAD";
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
      }).pipe(Effect.mapError((e) => new ControlPlaneError({ code: "external_error", message: e.message })));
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
        return yield* new ControlPlaneError({
          code: upstream.status === 404 ? "not_found" : "external_error",
          message: `R2 object returned HTTP ${upstream.status}`,
        });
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
    if ((method === "GET" || method === "HEAD") && artifactMatch) {
      yield* serveArtifact(ctx, deps, artifactMatch[1] ?? "", artifactMatch[2] ?? "");
      return true;
    }
    return false;
  });
