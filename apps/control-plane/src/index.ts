import { mkdtempSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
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
import { type ControlPlaneTokens, verifyOperator } from "./http-security";
import { makeControlPlaneHttpHandler, validateServerOptions } from "./server-wiring";
import { makeUseCaseRouter } from "./use-case-http";
import { makeUseCaseMcp } from "./use-case-mcp";
import { makeWebPage } from "./web-page";

/** How long any request may take to arrive, unless the largest file that a worker may send needs longer. */
const REQUEST_TIMEOUT_MS = 30 * 60_000;
/**
 * How long a stop lets clients finish before it cuts them off. A service manager gives the whole stop
 * STOP_TIMEOUT_SEC, and the database is closed after this.
 */
const CLOSE_GRACE_MS = 5_000;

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

const resolveConfigPath = (resolvedDbPath: string, explicitConfigPath: string | undefined): string => {
  if (explicitConfigPath !== undefined) return atHome(explicitConfigPath);
  if (resolvedDbPath === ":memory:") return join(mkdtempSync(join(tmpdir(), "factorify-config-")), "config.toml");
  return join(dirname(resolvedDbPath), "config.toml");
};

export const startControlPlaneServer = (opts: ControlPlaneServerOptions) =>
  Effect.gen(function* () {
    const optionError = validateServerOptions(opts);
    if (optionError !== undefined) return yield* optionError;

    const resolvedDbPath = atHome(opts.dbPath);
    const db: SqliteDb = yield* openSqliteDb(resolvedDbPath);
    yield* runMigrations(db);
    const resolvedConfigPath = resolveConfigPath(resolvedDbPath, opts.configPath);
    const configStore = yield* createConfigStore(resolvedConfigPath);
    const artifactsRoot = atHome(opts.allowedArtifactsRoot ?? join(dirname(resolvedDbPath), "artifacts"));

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

    const server = createServer(
      makeControlPlaneHttpHandler({
        host: opts.host,
        allowedHosts: opts.allowedHosts ?? [],
        useCaseDeps,
        tokens,
        admitsOperator,
        activeSseResponses,
        serveUseCase,
        serveMcp,
        page,
        runPromise,
      }),
    );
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

    const background = yield* Effect.forEach(
      [runScheduleTicker(useCaseDeps), runLocalFileMover(useCaseDeps), runDatabaseBackups(useCaseDeps), runOutboundWebhookDelivery(useCaseDeps)],
      (work) => Effect.forkDetach(work),
    );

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

const startFromEnv = (): void => {
  for (const output of [process.stdout, process.stderr]) output.on("error", () => undefined);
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
};

const isMain = Boolean(
  process.argv[1] &&
    (resolve(process.argv[1]).endsWith("/apps/control-plane/src/index.ts") ||
      resolve(process.argv[1]).endsWith("/control-plane.mjs")),
);
if (isMain) startFromEnv();
