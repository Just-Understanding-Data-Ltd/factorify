import { readDatabaseSelection } from "../../../scripts/scaffold-database-lib";
import { readFile } from "node:fs/promises";
import { readWorktreeContext } from "../../../scripts/worktree/context";
import { resolveLocalPostgres } from "../../../scripts/postgres-connections";
import { resolve } from "node:path";
import { Schema } from "effect";
import { project } from "../../../project.config";
import {
  readExecution,
  validateNative,
  type Environment,
} from "../../../scripts/setup-lib";
const environmentFromProcess = (): Environment => {
  const environment = process.env.NATIVE_ENVIRONMENT ?? "local";
  if (
    environment === "local" ||
    environment === "staging" ||
    environment === "prod"
  )
    return environment;
  throw new Error("Set NATIVE_ENVIRONMENT=local|staging|prod");
};
/** The fields of the dev runtime's state/runtime.json (DevelopmentRuntimeSchema) read here. */
const ActiveRuntime = Schema.fromJsonString(
  Schema.NullOr(
    Schema.Struct({ root: Schema.String, pid: Schema.Int, api: Schema.String }),
  ),
);
export async function nativeConfiguration(
  root = process.cwd(),
  environment: Environment = environmentFromProcess(),
  cleanup = false,
) {
  const databaseSelection = await readDatabaseSelection(root);
  if (!databaseSelection.decision)
    throw new Error("Database choice is undecided. Run pnpm run setup first.");
  const execution = await readExecution(root);
  if (execution.temporal !== true && !cleanup)
    throw new Error(
      "Temporal is disabled or undecided. Run pnpm run setup first.",
    );
  const configuration = execution.environments[environment];
  if (!configuration)
    throw new Error(`Run pnpm run setup --environment ${environment}`);
  const errors = validateNative(configuration, environment);
  if (errors.length) throw new Error(errors.join("; "));
  const apiKey =
    configuration.auth === "api-key" ? process.env.TEMPORAL_API_KEY : undefined;
  if (configuration.auth === "api-key" && !apiKey)
    throw new Error("Inject TEMPORAL_API_KEY from 1Password");
  const certificate =
    configuration.auth === "mtls"
      ? process.env.TEMPORAL_CLIENT_CERT
      : undefined;
  const key =
    configuration.auth === "mtls" ? process.env.TEMPORAL_CLIENT_KEY : undefined;
  if (configuration.auth === "mtls" && (!certificate || !key))
    throw new Error(
      "Inject TEMPORAL_CLIENT_CERT and TEMPORAL_CLIENT_KEY from 1Password",
    );
  const rootCA = process.env.TEMPORAL_SERVER_CA;
  const tls = configuration.tls
    ? {
        ...(rootCA ? { serverRootCACertificate: Buffer.from(rootCA) } : {}),
        ...(certificate && key
          ? {
              clientCertPair: {
                crt: Buffer.from(certificate),
                key: Buffer.from(key),
              },
            }
          : {}),
      }
    : undefined;
  let apiUrl = configuration.apiUrl;
  if (
    environment === "local" &&
    ["localhost", "127.0.0.1"].includes(new URL(apiUrl).hostname)
  ) {
    const active = Schema.decodeUnknownSync(ActiveRuntime)(
      await readFile(resolve(root, "state/runtime.json"), "utf8").catch(
        () => "null",
      ),
    );
    if (active?.root === root) {
      try {
        process.kill(active.pid, 0);
        apiUrl = active.api;
      } catch {
        /* stale runtime: use saved configuration */
      }
    }
  }
  const local =
    environment === "local" ? await readWorktreeContext(root) : undefined;
  if (environment === "local" && !local)
    throw new Error(
      "Run pnpm worktree setup or pnpm infra:ensure before native execution",
    );
  const postgresUrls =
    local && databaseSelection.provider === "postgres" && !cleanup
      ? await resolveLocalPostgres(root)
      : undefined;
  return {
    ...configuration,
    apiUrl: local ? `http://127.0.0.1:${local.ports.api}` : apiUrl,
    environment,
    project: project.slug,
    prefix: local?.prefix ?? configuration.queuePrefix,
    dispatcherUrl: local
      ? `http://127.0.0.1:${local.ports.dispatcher}`
      : configuration.dispatcherUrl,
    ...(local
      ? {
          dispatcherPort: local.ports.dispatcher,
          worktreeRoot: local.root,
          worktreeId: local.id,
        }
      : {}),
    ...(postgresUrls ? { postgresUrls } : {}),
    connection: {
      address: configuration.address,
      ...(tls !== undefined ? { tls } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
    },
    database: databaseSelection.provider,
  };
}
export type NativeConfig = Awaited<ReturnType<typeof nativeConfiguration>>;
export const taskQueue = (
  config: Pick<NativeConfig, "prefix">,
  target: "rendering" | "agent-runtime",
) => `${config.prefix}-${target}`;
export const temporalWorkflowId = (
  config: Pick<NativeConfig, "prefix">,
  tenantId: string,
  jobId: string,
) =>
  `${config.prefix}:native:${encodeURIComponent(tenantId)}:${encodeURIComponent(jobId)}`;
