import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Cause, Effect, Fiber, Option } from "effect";
import { CONTROL_PLANE_DEFAULTS } from "@tx-agent-kit/config";
import {
  ControlPlaneError,
  controlPlaneUseCases,
  createConfigStore,
  createSecretsCipher,
  loadVerticalPluginsFromDir,
  makeControlPlaneDeps,
  makeEventBus,
  openSqliteDb,
  type R2S3Config,
  runMigrations,
  runScheduleTicker,
  type SqliteDb,
  runLocalFileMover,
  sweepControlPlane,
} from "@tx-agent-kit/application/control-plane";
import { sendJson } from "./http-ctx";
import { BASE_SECURITY_HEADERS, type ControlPlaneTokens, checkCrossSiteCsrf, errorResponse, isOperatorRequest, operatorRequired } from "./http-security";
import { handleRunAttachmentUpload } from "./media-upload";
import { handlePublishedFileRead, handleRunFileUpload, isRunFileUpload } from "./run-file-upload";
import { handleTransportRoute } from "./routes-transport";
import { makeUseCaseRouter } from "./use-case-http";
import { makeUseCaseMcp } from "./use-case-mcp";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
/**
 * How much of an oversized upload is read and thrown away so the client can finish sending and
 * read its 413. Past this the connection is cut: nobody honest sends that much after a refusal.
 */
const MAX_DISCARDED_BODY_BYTES = 64 * 1024 * 1024;

/** How long a JSON body may take to arrive. */
const BODY_TIMEOUT = "120 seconds";
/** How long any request may take to arrive: a worker's finished video over a slow link. */
const REQUEST_TIMEOUT_MS = 30 * 60_000;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".woff2": "font/woff2",
};

const endSseSafely = (res: ServerResponse): void => {
  try {
    res.end();
  } catch {
    // already closed
  }
};

const expandHome = (p: string): string =>
  p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;

const readBody = (req: IncomingMessage): Effect.Effect<string, ControlPlaneError> =>
  Effect.callback<string, ControlPlaneError>((resume) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (settled) {
        if (total > MAX_DISCARDED_BODY_BYTES) req.destroy();
        return;
      }
      if (total > MAX_BODY_BYTES) {
        // Stop buffering but keep reading: the rest of the upload is discarded (above) so the
        // client finishes sending and reads the 413. Closing the socket mid-upload instead made
        // the client see a reset connection. The HTTP parser knows where this body ends, so the
        // remainder is never read as a next request and the connection stays usable.
        settled = true;
        chunks.length = 0;
        resume(
          Effect.fail(
            new ControlPlaneError({
              code: "payload_too_large",
              message: `Request body exceeds ${MAX_BODY_BYTES} bytes limit`,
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
        resume(Effect.succeed(Buffer.concat(chunks).toString("utf8")));
      }
    });
    req.on("error", () => {
      if (!settled) {
        settled = true;
        resume(
          Effect.fail(
            new ControlPlaneError({
              code: "bad_request",
              message: "Request stream aborted",
            }),
          ),
        );
      }
    });
  });

export interface ControlPlaneServerOptions {
  readonly dbPath: string;
  readonly configPath?: string;
  /** The key that saved provider keys are encrypted with; the operator's own keyfile by default. */
  readonly secretsKeyPath?: string;
  readonly host: string;
  readonly port: number;
  readonly verticalsDir?: string;
  readonly webDistDir?: string;
  readonly allowedArtifactsRoot?: string;
  readonly workerBearerToken?: string;
  /** Asked of every operator request when set (FACTORIFY_OPERATOR_TOKEN); required beyond loopback. */
  readonly operatorToken?: string;
  readonly resendApiKey?: string;
  readonly r2Config?: R2S3Config;
  /** Extra Host names a loopback control plane answers to (FACTORIFY_ALLOWED_HOSTS). */
  readonly allowedHosts?: ReadonlyArray<string>;
}

const MIN_OPERATOR_TOKEN_LENGTH = 16;

const isLoopbackHost = (host: string): boolean =>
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
 * rebinding: a web page whose name now resolves to 127.0.0.1 is same-origin to the browser.
 * Only loopback names (and any the operator lists) are answered. A control plane bound to
 * another address keeps its own exposure rules.
 */
const hostHeaderAllowed = (
  boundHost: string,
  header: string | undefined,
  allowed: ReadonlyArray<string>,
): boolean => {
  if (!isLoopbackHost(boundHost) || header === undefined) return true;
  const name = hostHeaderName(header);
  return isLoopbackHost(name) || name.endsWith(".localhost") || allowed.some((a) => a.trim().toLowerCase() === name);
};

export const startControlPlaneServer = (opts: ControlPlaneServerOptions) =>
  Effect.gen(function* () {
    // Every worker route skips its bearer check when no token is set, so a control plane
    // reachable from another machine must have one.
    if (!opts.workerBearerToken && !isLoopbackHost(opts.host)) {
      return yield* new ControlPlaneError({
        code: "bad_request",
        message: `Set FACTORIFY_WORKER_TOKEN before binding the control plane to ${opts.host}; without it any caller can act as a worker.`,
      });
    }
    // An operator may read every run and set the programs workers start, so once another machine can
    // reach the control plane (its address, or a proxy's host name it answers to) that needs a token.
    const exposed = !isLoopbackHost(opts.host) || (opts.allowedHosts ?? []).length > 0;
    if (!opts.operatorToken && exposed) {
      return yield* new ControlPlaneError({
        code: "bad_request",
        message:
          "Set FACTORIFY_OPERATOR_TOKEN before binding the control plane beyond loopback or setting FACTORIFY_ALLOWED_HOSTS; without it any caller can act as an operator.",
      });
    }
    if (opts.operatorToken !== undefined) {
      const problem =
        opts.operatorToken.length < MIN_OPERATOR_TOKEN_LENGTH
          ? `FACTORIFY_OPERATOR_TOKEN must be at least ${MIN_OPERATOR_TOKEN_LENGTH} characters`
          : !opts.workerBearerToken
            ? "FACTORIFY_OPERATOR_TOKEN needs FACTORIFY_WORKER_TOKEN as well, so workers can sign in as workers"
            : opts.workerBearerToken === opts.operatorToken
              ? "FACTORIFY_OPERATOR_TOKEN must differ from FACTORIFY_WORKER_TOKEN, or every worker is an operator"
              : undefined;
      if (problem !== undefined) return yield* new ControlPlaneError({ code: "bad_request", message: problem });
    }
    const resolvedDbPath = expandHome(opts.dbPath);
    const db: SqliteDb = yield* openSqliteDb(resolvedDbPath);
    yield* runMigrations(db);
    // An in-memory database has no folder, and dirname(":memory:") is the working directory,
    // so its config goes to a fresh temp folder instead of the repo or service root.
    const resolvedConfigPath = expandHome(
      opts.configPath ??
        (resolvedDbPath === ":memory:"
          ? join(mkdtempSync(join(tmpdir(), "factorify-config-")), "config.toml")
          : join(dirname(resolvedDbPath), "config.toml")),
    );
    const configStore = yield* createConfigStore(resolvedConfigPath);
    const artifactsRoot = expandHome(
      opts.allowedArtifactsRoot ?? join(dirname(resolvedDbPath), "artifacts"),
    );

    const secretsCipher = yield* createSecretsCipher(opts.secretsKeyPath ?? (opts.dbPath === ":memory:" ? ":memory:" : undefined));
    const useCaseDeps = makeControlPlaneDeps({
      db,
      dbPath: resolvedDbPath,
      configStore,
      secretsCipher,
      bus: makeEventBus(),
      artifactsRoot,
      ...(opts.resendApiKey ? { resendApiKey: opts.resendApiKey } : {}),
      ...(opts.r2Config ? { r2Config: opts.r2Config } : {}),
      ...(resolvedDbPath === ":memory:" ? {} : { localBackupsDir: join(dirname(resolvedDbPath), "backups") }),
    });
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    const tokens: ControlPlaneTokens = {
      worker: opts.workerBearerToken,
      operator: opts.operatorToken,
      // A lookup that fails admits nobody.
      accountRole: (token) => Option.getOrUndefined(runSync(Effect.option(useCaseDeps.serviceAccounts.authenticate(token))))?.role,
    };
    const { execRepo, runtimeMetrics, backup: runBackup } = useCaseDeps;
    // Seeds the built-in providers too.
    const providers = yield* useCaseDeps.providerCredentials.listProviders().pipe(
      Effect.mapError(({ code, message }) => new ControlPlaneError({ code, message })),
    );
    const activeSseResponses = new Set<ServerResponse>();
    const serveUseCase = makeUseCaseRouter(controlPlaneUseCases, useCaseDeps, tokens);
    const serveMcp = makeUseCaseMcp(controlPlaneUseCases, useCaseDeps, tokens);

    yield* execRepo.ensureQueue("default", "intake", 4);
    if (opts.verticalsDir) {
      yield* loadVerticalPluginsFromDir(db, opts.verticalsDir, providers);
    }

    const webDir = opts.webDistDir && existsSync(opts.webDistDir) ? realpathSync(opts.webDistDir) : undefined;
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const runPromiseExit = Effect.runPromiseExitWith(services);

    const serveStatic = (method: string, pathname: string, res: ServerResponse): boolean => {
      if (!webDir || !existsSync(webDir)) return false;
      // API and health paths never fall back to the workbench page: an unknown one is a JSON 404.
      if (/^\/(?:v1|health)(?:\/|$)/.test(pathname)) return false;
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        return false;
      }
      const safeRel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
      const candidate = resolve(webDir, safeRel);
      let target = join(webDir, "index.html");
      if (candidate.startsWith(`${webDir}${sep}`) && existsSync(candidate) && statSync(candidate).isFile()) {
        const realCand = realpathSync(candidate);
        if (realCand.startsWith(`${webDir}${sep}`)) target = realCand;
      }
      if (!existsSync(target)) return false;
      const buf = readFileSync(target);
      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": MIME_BY_EXT[extname(target)] ?? "application/octet-stream",
        "Content-Length": String(buf.byteLength),
      });
      res.end(method === "HEAD" ? undefined : buf);
      return true;
    };

    const server = createServer((req, res) => {
      const reqStart = performance.now();
      if (!hostHeaderAllowed(opts.host, req.headers.host, opts.allowedHosts ?? [])) {
        sendJson(res, 421, {
          error: "This control plane does not answer to that host name; add it to FACTORIFY_ALLOWED_HOSTS if it is yours.",
        });
        return;
      }
      const rawReqUrl = req.url ?? "/";
      const isSseStream = rawReqUrl === "/v1/events" || rawReqUrl.startsWith("/v1/events?");
      res.on("finish", () => {
        if (!isSseStream) {
          runtimeMetrics.recordRequest(performance.now() - reqStart, res.statusCode);
        }
      });
      const program = Effect.gen(function* () {
        const url = new URL(req.url ?? "/", `http://${opts.host}:${opts.port}`);
        const method = req.method ?? "GET";
        const isBinaryAttachmentUpload = method === "POST" && /^\/v1\/runs\/[^/]+\/attachments$/.test(url.pathname);
        const bodyText =
          method === "GET" || method === "HEAD" || isBinaryAttachmentUpload || isRunFileUpload(method, url.pathname)
            ? ""
            : yield* readBody(req).pipe(
                Effect.timeoutOrElse({
                  duration: BODY_TIMEOUT,
                  orElse: () => Effect.fail(new ControlPlaneError({ code: "bad_request", message: "The request body took too long to arrive" })),
                }),
              );
        const ctx = {
          method,
          pathname: url.pathname,
          query: url.searchParams,
          bodyText,
          authHeader: req.headers.authorization,
          req,
          res,
        };

        // Before any handler: a browser on another site must not change state here.
        if (method !== "GET" && method !== "HEAD") yield* checkCrossSiteCsrf(req);

        // Both check each use case's own auth.
        if (yield* serveUseCase(ctx)) return;
        if (yield* serveMcp(ctx)) return;
        if (yield* handleRunFileUpload(ctx, useCaseDeps, tokens)) return;
        if (yield* handlePublishedFileRead(ctx, useCaseDeps, tokens)) return;

        // Everything else is for operators: docs, live events, media, uploads and the workbench itself.
        if (tokens.operator !== undefined && !isOperatorRequest(ctx.authHeader, tokens)) return yield* operatorRequired();

        if (yield* handleTransportRoute(ctx, { ...useCaseDeps, activeSseResponses })) return;

        if (yield* handleRunAttachmentUpload(ctx, useCaseDeps)) return;

        if ((method === "GET" || method === "HEAD") && serveStatic(method, url.pathname, res)) return;
        sendJson(res, 404, { error: "Not found", path: url.pathname });
      }).pipe(
        Effect.catch((err) =>
          Effect.sync(() => {
            if (!res.headersSent) {
              const { status, body } = errorResponse(err);
              // Makes a browser ask for the operator token.
              if (status === 401 && tokens.operator !== undefined) res.setHeader("WWW-Authenticate", 'Basic realm="Factorify", charset="UTF-8"');
              sendJson(res, status, body);
            }
          }),
        ),
      );

      void runPromiseExit(program).then((exit) => {
        if (exit._tag === "Failure" && !res.headersSent) {
          void runPromise(Effect.logError(`Unhandled control-plane error: ${String(Cause.squash(exit.cause))}`));
          sendJson(res, 500, { error: "Internal server error" });
        }
      });
    });

    server.headersTimeout = 30_000;
    server.requestTimeout = REQUEST_TIMEOUT_MS;

    let reaperRunning = false;
    const reaperTimer = setInterval(() => {
      if (reaperRunning) return;
      reaperRunning = true;
      void runPromise(
        sweepControlPlane(useCaseDeps, new Date()).pipe(Effect.ensuring(Effect.sync(() => { reaperRunning = false; }))),
      );
    }, configStore.getConfig().workers.heartbeatIntervalSec * 1000);

    const backupTimer = opts.r2Config
      ? setInterval(() => {
          void runPromise(
            runBackup("system:hourly-backup").pipe(
              Effect.catchCause((cause) => Effect.logWarning("Hourly SQLite backup failed", Cause.pretty(cause))),
            ),
          );
        }, 3_600_000)
      : undefined;

    const schedulerFiber = yield* runScheduleTicker(useCaseDeps).pipe(Effect.forkDetach);
    const localFilesFiber = yield* runLocalFileMover(useCaseDeps).pipe(Effect.forkDetach);

    yield* Effect.callback<void>((resume) => {
      server.listen(opts.port, opts.host, () => resume(Effect.void));
    });

    const addr = server.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : opts.port;

    return {
      ...useCaseDeps,
      port: boundPort,
      close: () =>
        Effect.gen(function* () {
          clearInterval(reaperTimer);
          yield* Fiber.interrupt(schedulerFiber);
          yield* Fiber.interrupt(localFilesFiber);
          if (backupTimer) clearInterval(backupTimer);
          for (const sseRes of Array.from(activeSseResponses)) {
            endSseSafely(sseRes);
          }
          activeSseResponses.clear();
          yield* Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          });
          yield* db.close();
        }),
    };
  });

const isMain = Boolean(
  process.argv[1] &&
    (resolve(process.argv[1]).endsWith("/apps/control-plane/src/index.ts") ||
      resolve(process.argv[1]).endsWith("/control-plane.mjs")),
);
if (isMain) {
  const host = process.env.FACTORIFY_BIND_HOST ?? CONTROL_PLANE_DEFAULTS.host;
  const port = Number(process.env.FACTORIFY_PORT ?? CONTROL_PLANE_DEFAULTS.port);
  const dbPath = process.env.FACTORIFY_SQLITE_PATH ?? CONTROL_PLANE_DEFAULTS.sqlitePath;
  const verticalsDir = process.env.FACTORIFY_VERTICALS_DIR ?? resolve(process.cwd(), "verticals");
  const webDistDir = process.env.FACTORIFY_WEB_DIST_DIR ?? resolve(process.cwd(), "apps/workbench/dist");
  const r2Access = process.env.R2_ACCESS_KEY_ID;
  const r2Secret = process.env.R2_SECRET_ACCESS_KEY;
  const r2AccountId = process.env.R2_ACCOUNT_ID;
  if (r2Access && r2Secret && !r2AccountId) {
    process.stderr.write("R2 keys are set but R2_ACCOUNT_ID is not: database backups and R2 artifacts are off until it is.\n");
  }

  void Effect.runPromise(
    startControlPlaneServer({
      host,
      port,
      dbPath,
      configPath: process.env.FACTORIFY_CONFIG_PATH ?? CONTROL_PLANE_DEFAULTS.configPath,
      verticalsDir,
      webDistDir,
      ...(process.env.FACTORIFY_ARTIFACTS_ROOT ? { allowedArtifactsRoot: process.env.FACTORIFY_ARTIFACTS_ROOT } : {}),
      ...(process.env.FACTORIFY_WORKER_TOKEN ? { workerBearerToken: process.env.FACTORIFY_WORKER_TOKEN } : {}),
      ...(process.env.FACTORIFY_OPERATOR_TOKEN ? { operatorToken: process.env.FACTORIFY_OPERATOR_TOKEN } : {}),
      ...(process.env.FACTORIFY_ALLOWED_HOSTS
        ? { allowedHosts: process.env.FACTORIFY_ALLOWED_HOSTS.split(",").filter((h) => h.trim().length > 0) }
        : {}),
      ...(process.env.RESEND_API_KEY ? { resendApiKey: process.env.RESEND_API_KEY } : {}),
      ...(r2Access && r2Secret && r2AccountId
        ? {
            r2Config: {
              accountId: r2AccountId,
              bucket: process.env.R2_BUCKET ?? CONTROL_PLANE_DEFAULTS.r2Bucket,
              accessKeyId: r2Access,
              secretAccessKey: r2Secret,
            },
          }
        : {}),
    }).pipe(
      Effect.tap((srv) =>
        Effect.sync(() => {
          const shutdown = () => {
            void Effect.runPromise(srv.close()).finally(() => process.exit(0));
          };
          process.on("SIGTERM", shutdown);
          process.on("SIGINT", shutdown);
        }),
      ),
      Effect.tap((srv) =>
        Effect.log(`Factorify Control Plane listening on http://${host}:${srv.port} (sqlite=${dbPath})`),
      ),
    ),
  );
}
