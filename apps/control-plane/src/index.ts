import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect, Fiber } from "effect";
import { atHome, codeVersion, CONTROL_PLANE_DEFAULTS, missingR2Settings, r2FromEnv } from "@factorify/config";
import {
  configWarnings,
  type ControlPlaneError,
  controlPlaneUseCases,
  createConfigStore,
  createConfiguredQueues,
  createSecretsCipher,
  loadVerticalPluginsFromDir,
  makeControlPlaneDeps,
  makeEventBus,
  type NameLookup,
  openSqliteDb,
  type R2S3Config,
  refuse,
  runDatabaseBackups,
  runLocalFileMover,
  runMigrations,
  runOutboundWebhookDelivery,
  runScheduleTicker,
  type SqliteDb,
  sweepControlPlane,
  transferTimeoutMs,
} from "@factorify/application/control-plane";
import { BUILD_PAGE } from "@factorify/application/control-plane/schemas";
import { type ControlPlaneTokens, checkCrossSiteCsrf, errorResponse, isAllowedHost, logServerError, sendJson, verifyOperator } from "./http-security";
import { handleRunAttachmentUpload, isRunAttachmentUpload } from "./media-upload";
import { collectBody } from "./request-body";
import { handlePublishedFileRead, handleRunFileUpload, isRunFileUpload } from "./run-file-upload";
import { handleTransportRoute } from "./routes-transport";
import { makeUseCaseRouter } from "./use-case-http";
import { makeUseCaseMcp } from "./use-case-mcp";
import { makeWebPage } from "./web-page";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** How long any request may take to arrive, unless the largest file that a worker may send needs longer. */
const REQUEST_TIMEOUT_MS = 30 * 60_000;
/** How long a JSON body may take to arrive. */
const BODY_TIMEOUT = "120 seconds";
/**
 * How long a stop lets clients finish before it cuts them off. A service manager gives the whole stop
 * STOP_TIMEOUT_SEC, and the database is closed after this.
 */
const CLOSE_GRACE_MS = 5_000;

const readBody = (req: IncomingMessage): Effect.Effect<string, ControlPlaneError> =>
  collectBody(req, {
    maxBytes: MAX_BODY_BYTES,
    tooLarge: refuse("payload_too_large", `Request body exceeds ${MAX_BODY_BYTES} bytes limit`),
    aborted: "Request stream aborted",
  }).pipe(Effect.map((body) => body.toString("utf8")));

export interface ControlPlaneServerOptions {
  readonly dbPath: string;
  readonly configPath?: string;
  /** The key that saved provider keys are encrypted with; the operator's own keyfile by default. */
  readonly secretsKeyPath?: string;
  readonly host: string;
  readonly port: number;
  readonly verticalsDir?: string;
  /** Where the workbench is built into. */
  readonly webDistDir?: string;
  /** Which code this is, as `codeVersion` read it at the start. */
  readonly version?: string;
  readonly allowedArtifactsRoot?: string;
  readonly workerBearerToken?: string;
  /** Asked of every operator request when set (FACTORIFY_OPERATOR_TOKEN); required beyond loopback. */
  readonly operatorToken?: string;
  readonly resendApiKey?: string;
  readonly r2Config?: R2S3Config;
  /** Extra Host names a loopback control plane answers to, and the names of its workbench behind a proxy (FACTORIFY_ALLOWED_HOSTS). */
  readonly allowedHosts?: ReadonlyArray<string>;
  /** Lets an outbound webhook be sent to this machine or a private network (FACTORIFY_WEBHOOK_PRIVATE_ADDRESSES=1). */
  readonly webhookPrivateAddresses?: boolean;
  /** How the name of a webhook's receiver is asked for, in place of the name servers: for tests, which ask nobody. */
  readonly webhookNameLookup?: NameLookup;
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
  return isLoopbackHost(name) || name.endsWith(".localhost") || isAllowedHost(name, allowed);
};

export const startControlPlaneServer = (opts: ControlPlaneServerOptions) =>
  Effect.gen(function* () {
    if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65_535) return yield* refuse("bad_request", "FACTORIFY_PORT must be a whole number from 0 to 65535");
    // Every worker route skips its bearer check when no token is set, so a control plane
    // reachable from another machine must have one.
    if (!opts.workerBearerToken && !isLoopbackHost(opts.host)) {
      return yield* refuse("bad_request", `Set FACTORIFY_WORKER_TOKEN before binding the control plane to ${opts.host}; without it any caller can act as a worker.`);
    }
    // An operator may read every run and set the programs workers start, so once another machine can
    // reach the control plane (its address, or a proxy's host name it answers to) that needs a token.
    const exposed = !isLoopbackHost(opts.host) || (opts.allowedHosts ?? []).length > 0;
    if (!opts.operatorToken && exposed) {
      return yield* refuse("bad_request", "Set FACTORIFY_OPERATOR_TOKEN before binding the control plane beyond loopback or setting FACTORIFY_ALLOWED_HOSTS; without it any caller can act as an operator.");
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
      if (problem !== undefined) return yield* refuse("bad_request", problem);
    }
    const resolvedDbPath = atHome(opts.dbPath);
    const db: SqliteDb = yield* openSqliteDb(resolvedDbPath);
    yield* runMigrations(db);
    // An in-memory database has no folder, and dirname(":memory:") is the working directory,
    // so its config goes to a fresh temp folder instead of the repo or service root.
    const resolvedConfigPath = atHome(
      opts.configPath ??
        (resolvedDbPath === ":memory:"
          ? join(mkdtempSync(join(tmpdir(), "factorify-config-")), "config.toml")
          : join(dirname(resolvedDbPath), "config.toml")),
    );
    const configStore = yield* createConfigStore(resolvedConfigPath);
    const artifactsRoot = atHome(
      opts.allowedArtifactsRoot ?? join(dirname(resolvedDbPath), "artifacts"),
    );

    const page = makeWebPage(opts.webDistDir);
    if (opts.webDistDir !== undefined && !page.isBuilt()) {
      yield* Effect.logWarning(`The workbench is not built: there is no page in ${opts.webDistDir}. Build it with: ${BUILD_PAGE}`);
    }

    const secretsCipher = yield* createSecretsCipher(opts.secretsKeyPath ?? (opts.dbPath === ":memory:" ? ":memory:" : undefined));
    const verticalProblems: Array<string> = [];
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
      webhookPrivateAddresses: opts.webhookPrivateAddresses === true,
      ...(opts.webhookNameLookup ? { webhookNameLookup: opts.webhookNameLookup } : {}),
      build: { version: opts.version ?? "unknown", pageBuilt: page.isBuilt, verticalProblems },
    });
    const services = yield* Effect.context<never>();
    const runSync = Effect.runSyncWith(services);
    const runPromise = Effect.runPromiseWith(services);
    const tokens: ControlPlaneTokens = {
      worker: opts.workerBearerToken,
      operator: opts.operatorToken,
      accountRole: (token) => Effect.map(useCaseDeps.serviceAccounts.authenticate(token), (account) => account?.role),
    };
    const admitsOperator = (authHeader: string | undefined) => runSync(Effect.isSuccess(verifyOperator(authHeader, tokens)));
    const { runtimeMetrics } = useCaseDeps;
    // Seeds the built-in providers.
    const providers = yield* useCaseDeps.providerCredentials.ensureDefaults().pipe(
      Effect.andThen(useCaseDeps.providerCredentials.listProviders()),
      Effect.mapError(({ code, message }) => refuse(code, message)),
    );
    const activeSseResponses = new Set<ServerResponse>();
    const serveUseCase = makeUseCaseRouter(controlPlaneUseCases, useCaseDeps, tokens);
    const serveMcp = makeUseCaseMcp(controlPlaneUseCases, useCaseDeps, tokens, runPromise);

    yield* createConfiguredQueues(useCaseDeps);
    for (const { line, message } of yield* configWarnings(useCaseDeps)) {
      yield* Effect.logWarning(`${resolvedConfigPath}, line ${line}: ${message}`);
    }
    if (opts.verticalsDir) {
      const loaded = yield* loadVerticalPluginsFromDir(db, opts.verticalsDir, providers);
      verticalProblems.push(...loaded.flatMap(({ warnings }) => warnings));
    }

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
        // Only its path and query count.
        const here = "http://control-plane";
        if (!URL.canParse(rawReqUrl, here)) return yield* refuse("bad_request", "The address of the request cannot be read");
        const url = new URL(rawReqUrl, here);
        const method = req.method === undefined || req.method === "HEAD" ? "GET" : req.method;
        const bodyText =
          method === "GET" || isRunAttachmentUpload(method, url.pathname) || isRunFileUpload(method, url.pathname)
            ? ""
            : yield* readBody(req).pipe(
                Effect.timeoutOrElse({
                  duration: BODY_TIMEOUT,
                  orElse: () => Effect.fail(refuse("bad_request", "The request body took too long to arrive")),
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

        // Before any handler: a page from elsewhere must not change state here. A webhook delivery proves who it is
        // from with its signature, which no browser adds, so its sender may name any Origin.
        const isWebhookDelivery = /^\/v1\/webhooks\/[^/]+\/ingest$/.test(url.pathname);
        if (method !== "GET" && !isWebhookDelivery) yield* checkCrossSiteCsrf(req, opts.allowedHosts ?? []);

        // Both check each use case's own auth.
        if (yield* serveUseCase(ctx)) return;
        if (yield* serveMcp(ctx)) return;
        if (yield* handleRunFileUpload(ctx, useCaseDeps, tokens)) return;
        if (yield* handlePublishedFileRead(ctx, useCaseDeps, tokens)) return;

        // Everything else is for operators: docs, live events, media, uploads and the workbench itself.
        yield* verifyOperator(ctx.authHeader, tokens);

        if (yield* handleTransportRoute(ctx, { ...useCaseDeps, activeSseResponses, admitsOperator })) return;

        if (yield* handleRunAttachmentUpload(ctx, useCaseDeps)) return;

        if (method === "GET" && page.serve(url.pathname, res)) return;
        sendJson(res, 404, { error: "Not found", path: url.pathname });
      }).pipe(
        Effect.tapCause(logServerError),
        Effect.catch((err) =>
          Effect.sync(() => {
            if (!res.headersSent) {
              const { status, body } = errorResponse(err);
              // Makes a browser ask for the operator token. One that sent it was refused for something else, and would ask
              // for it again and again in place of showing what that is.
              if (status === 401 && !admitsOperator(req.headers.authorization)) res.setHeader("WWW-Authenticate", 'Basic realm="Factorify", charset="UTF-8"');
              sendJson(res, status, body);
            }
          }),
        ),
        // A bug, or an interruption from inside the work: left alone, either would end the process.
        Effect.catchCause(() =>
          Effect.sync(() => {
            if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
          }),
        ),
      );
      void runPromise(program);
    });

    server.headersTimeout = 30_000;
    server.requestTimeout = Math.max(REQUEST_TIMEOUT_MS, transferTimeoutMs(configStore.getConfig().storage.workerUploadMaxMb * 1024 * 1024));

    yield* Effect.callback<void, ControlPlaneError>((resume) => {
      const failed = (err: Error) => resume(refuse("external_error", `Cannot listen on ${opts.host}:${opts.port}: ${err.message}`));
      server.once("error", failed);
      server.listen(opts.port, opts.host, () => {
        server.off("error", failed);
        resume(Effect.void);
      });
    }).pipe(Effect.tapError(() => db.close()));
    const addr = server.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : opts.port;

    let reaperRunning = false;
    const reaperTimer = setInterval(() => {
      if (reaperRunning) return;
      reaperRunning = true;
      void runPromise(
        sweepControlPlane(useCaseDeps, new Date()).pipe(Effect.ensuring(Effect.sync(() => { reaperRunning = false; }))),
      );
    }, configStore.getConfig().workers.heartbeatIntervalSec * 1000);

    const background = yield* Effect.forEach([runScheduleTicker(useCaseDeps), runLocalFileMover(useCaseDeps), runDatabaseBackups(useCaseDeps), runOutboundWebhookDelivery(useCaseDeps)], (work) => Effect.forkDetach(work));

    return {
      ...useCaseDeps,
      port: boundPort,
      close: () =>
        Effect.gen(function* () {
          clearInterval(reaperTimer);
          yield* Fiber.interruptAll(background);
          for (const stream of activeSseResponses) stream.end();
          yield* Effect.callback<void>((resume) => {
            const idle = setInterval(() => server.closeIdleConnections(), 50);
            const last = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
            server.close(() => {
              clearInterval(idle);
              clearTimeout(last);
              resume(Effect.void);
            });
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
  // Its log is on a full disk, or whoever read it is gone. It goes on without.
  for (const output of [process.stdout, process.stderr]) output.on("error", () => undefined);
  // One that is left blank is not set, as everywhere: SQLite would keep a database without a name nowhere.
  const host = process.env.FACTORIFY_BIND_HOST || CONTROL_PLANE_DEFAULTS.host;
  const port = Number(process.env.FACTORIFY_PORT || CONTROL_PLANE_DEFAULTS.port);
  const dbPath = process.env.FACTORIFY_SQLITE_PATH || CONTROL_PLANE_DEFAULTS.sqlitePath;
  const verticalsDir = process.env.FACTORIFY_VERTICALS_DIR || resolve(process.cwd(), "verticals");
  const r2Config = r2FromEnv(process.env);
  const missing = missingR2Settings(process.env);
  if (missing.length > 0) {
    process.stderr.write(`R2 is off: ${missing.join(", ")} not set. The database is not copied to R2, and finished files stay on this computer.\n`);
  }

  void Effect.runPromise(
    startControlPlaneServer({
      host,
      port,
      dbPath,
      configPath: process.env.FACTORIFY_CONFIG_PATH || CONTROL_PLANE_DEFAULTS.configPath,
      verticalsDir,
      webDistDir: resolve(process.cwd(), "apps/workbench/dist"),
      version: codeVersion(),
      ...(process.env.FACTORIFY_ARTIFACTS_ROOT ? { allowedArtifactsRoot: process.env.FACTORIFY_ARTIFACTS_ROOT } : {}),
      ...(process.env.FACTORIFY_WORKER_TOKEN ? { workerBearerToken: process.env.FACTORIFY_WORKER_TOKEN } : {}),
      ...(process.env.FACTORIFY_OPERATOR_TOKEN ? { operatorToken: process.env.FACTORIFY_OPERATOR_TOKEN } : {}),
      ...(process.env.FACTORIFY_ALLOWED_HOSTS
        ? { allowedHosts: process.env.FACTORIFY_ALLOWED_HOSTS.split(",").filter((h) => h.trim().length > 0) }
        : {}),
      ...(process.env.RESEND_API_KEY ? { resendApiKey: process.env.RESEND_API_KEY } : {}),
      ...(r2Config ? { r2Config } : {}),
      webhookPrivateAddresses: process.env.FACTORIFY_WEBHOOK_PRIVATE_ADDRESSES === "1",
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
      Effect.catch(({ message }) =>
        Effect.sync(() => {
          process.stderr.write(`The control plane does not start: ${message}\n`);
          process.exit(1);
        }),
      ),
    ),
  );
}
