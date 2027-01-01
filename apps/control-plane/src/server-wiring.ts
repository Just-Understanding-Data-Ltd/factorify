/** Option validation and HTTP request dispatch extracted from apps/control-plane/src/index.ts. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import { type ControlPlaneDeps, type ControlPlaneError, refuse } from "@factorify/application/control-plane";
import {
  type ControlPlaneTokens,
  checkCrossSiteCsrf,
  errorResponse,
  isAllowedHost,
  logServerError,
  sendJson,
  verifyOperator,
} from "./http-security";
import { handleRunAttachmentUpload, isRunAttachmentUpload } from "./media-upload";
import { collectBody } from "./request-body";
import { handlePublishedFileRead, handleRunFileUpload, isRunFileUpload } from "./run-file-upload";
import { handleTransportRoute } from "./routes-transport";
import type { makeUseCaseRouter } from "./use-case-http";
import type { makeUseCaseMcp } from "./use-case-mcp";
import type { makeWebPage } from "./web-page";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** How long a JSON body may take to arrive. */
const BODY_TIMEOUT = "120 seconds";
const MIN_OPERATOR_TOKEN_LENGTH = 16;

const readBody = (req: IncomingMessage): Effect.Effect<string, ControlPlaneError> =>
  collectBody(req, {
    maxBytes: MAX_BODY_BYTES,
    tooLarge: refuse("payload_too_large", `Request body exceeds ${MAX_BODY_BYTES} bytes limit`),
    aborted: "Request stream aborted",
  }).pipe(Effect.map((body) => body.toString("utf8")));

export const isLoopbackHost = (host: string): boolean =>
  host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);

/** The host name of a Host header, without its port and IPv6 brackets. */
const hostHeaderName = (header: string): string => {
  const trimmed = header.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed.slice(1) : trimmed.slice(1, end);
  }
  const colon = trimmed.lastIndexOf(":");
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
};

/**
 * Bound to loopback the worker token is optional, so the Host header is the guard against DNS
 * rebinding: only loopback names (and any the operator lists) are answered.
 */
export const hostHeaderAllowed = (
  boundHost: string,
  header: string | undefined,
  allowed: ReadonlyArray<string>,
): boolean => {
  if (!isLoopbackHost(boundHost) || header === undefined) return true;
  const name = hostHeaderName(header);
  return isLoopbackHost(name) || name.endsWith(".localhost") || isAllowedHost(name, allowed);
};

export interface ServerExposureOptions {
  readonly host: string;
  readonly port: number;
  readonly workerBearerToken?: string | undefined;
  readonly operatorToken?: string | undefined;
  readonly allowedHosts?: ReadonlyArray<string> | undefined;
}

/** Validate port and authentication tokens before binding the control plane socket. */
export const validateServerOptions = (opts: ServerExposureOptions): ControlPlaneError | undefined => {
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65_535) {
    return refuse("bad_request", "FACTORIFY_PORT must be a whole number from 0 to 65535");
  }
  if (!opts.workerBearerToken && !isLoopbackHost(opts.host)) {
    return refuse("bad_request", `Set FACTORIFY_WORKER_TOKEN before binding the control plane to ${opts.host}; without it any caller can act as a worker.`);
  }
  const exposed = !isLoopbackHost(opts.host) || (opts.allowedHosts ?? []).length > 0;
  if (!opts.operatorToken && exposed) {
    return refuse("bad_request", "Set FACTORIFY_OPERATOR_TOKEN before binding the control plane beyond loopback or setting FACTORIFY_ALLOWED_HOSTS; without it any caller can act as an operator.");
  }
  if (opts.operatorToken === undefined) return undefined;
  if (opts.operatorToken.length < MIN_OPERATOR_TOKEN_LENGTH) {
    return refuse("bad_request", `FACTORIFY_OPERATOR_TOKEN must be at least ${MIN_OPERATOR_TOKEN_LENGTH} characters`);
  }
  if (!opts.workerBearerToken) {
    return refuse("bad_request", "FACTORIFY_OPERATOR_TOKEN needs FACTORIFY_WORKER_TOKEN as well, so workers can sign in as workers");
  }
  if (opts.workerBearerToken === opts.operatorToken) {
    return refuse("bad_request", "FACTORIFY_OPERATOR_TOKEN must differ from FACTORIFY_WORKER_TOKEN, or every worker is an operator");
  }
  return undefined;
};

interface HttpHandlerDeps {
  readonly host: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly useCaseDeps: ControlPlaneDeps;
  readonly tokens: ControlPlaneTokens;
  readonly admitsOperator: (authHeader: string | undefined) => boolean;
  readonly activeSseResponses: Set<ServerResponse>;
  readonly serveUseCase: ReturnType<typeof makeUseCaseRouter>;
  readonly serveMcp: ReturnType<typeof makeUseCaseMcp>;
  readonly page: ReturnType<typeof makeWebPage>;
  readonly runPromise: (effect: Effect.Effect<void>) => Promise<void>;
}

const readJsonRequestBody = (req: IncomingMessage, method: string, pathname: string): Effect.Effect<string, ControlPlaneError> => {
  if (method === "GET" || isRunAttachmentUpload(method, pathname) || isRunFileUpload(method, pathname)) {
    return Effect.succeed("");
  }
  return readBody(req).pipe(
    Effect.timeoutOrElse({
      duration: BODY_TIMEOUT,
      orElse: () => Effect.fail(refuse("bad_request", "The request body took too long to arrive")),
    }),
  );
};

const dispatchControlPlaneRequest = (
  deps: HttpHandlerDeps,
  req: IncomingMessage,
  res: ServerResponse,
  rawReqUrl: string,
): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const here = "http://control-plane";
    if (!URL.canParse(rawReqUrl, here)) return yield* refuse("bad_request", "The address of the request cannot be read");
    const url = new URL(rawReqUrl, here);
    const method = req.method === undefined || req.method === "HEAD" ? "GET" : req.method;
    const bodyText = yield* readJsonRequestBody(req, method, url.pathname);
    const ctx = { method, pathname: url.pathname, query: url.searchParams, bodyText, authHeader: req.headers.authorization, req, res };

    const isWebhookDelivery = /^\/v1\/webhooks\/[^/]+\/ingest$/.test(url.pathname);
    if (method !== "GET" && !isWebhookDelivery) yield* checkCrossSiteCsrf(req, deps.allowedHosts);

    if (yield* deps.serveUseCase(ctx)) return;
    if (yield* deps.serveMcp(ctx)) return;
    if (yield* handleRunFileUpload(ctx, deps.useCaseDeps, deps.tokens)) return;
    if (yield* handlePublishedFileRead(ctx, deps.useCaseDeps, deps.tokens)) return;

    yield* verifyOperator(ctx.authHeader, deps.tokens);
    if (yield* handleTransportRoute(ctx, { ...deps.useCaseDeps, activeSseResponses: deps.activeSseResponses, admitsOperator: deps.admitsOperator })) return;
    if (yield* handleRunAttachmentUpload(ctx, deps.useCaseDeps)) return;
    if (method === "GET" && deps.page.serve(url.pathname, res)) return;
    sendJson(res, 404, { error: "Not found", path: url.pathname });
  });

/** Build the Node HTTP request handler for the control plane. */
export const makeControlPlaneHttpHandler = (deps: HttpHandlerDeps) => (req: IncomingMessage, res: ServerResponse): void => {
  const reqStart = performance.now();
  if (!hostHeaderAllowed(deps.host, req.headers.host, deps.allowedHosts)) {
    sendJson(res, 421, {
      error: "This control plane does not answer to that host name; add it to FACTORIFY_ALLOWED_HOSTS if it is yours.",
    });
    return;
  }
  const rawReqUrl = req.url ?? "/";
  const isSseStream = rawReqUrl === "/v1/events" || rawReqUrl.startsWith("/v1/events?");
  res.on("finish", () => {
    if (!isSseStream) deps.useCaseDeps.runtimeMetrics.recordRequest(performance.now() - reqStart, res.statusCode);
  });

  const program = dispatchControlPlaneRequest(deps, req, res, rawReqUrl).pipe(
    Effect.tapCause(logServerError),
    Effect.catch((err) =>
      Effect.sync(() => {
        if (res.headersSent) return;
        const { status, body } = errorResponse(err);
        if (status === 401 && !deps.admitsOperator(req.headers.authorization)) {
          res.setHeader("WWW-Authenticate", 'Basic realm="Factorify", charset="UTF-8"');
        }
        sendJson(res, status, body);
      }),
    ),
    Effect.catchCause(() =>
      Effect.sync(() => {
        if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
      }),
    ),
  );
  void deps.runPromise(program);
};
