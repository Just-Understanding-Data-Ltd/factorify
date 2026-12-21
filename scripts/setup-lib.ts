import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Option, Schema } from "effect";
import { Prompt } from "effect/cli";
import { NodeServices } from "@effect/platform-node";
import { causeCode } from "@tx-agent-kit/local-runtime/errors";
import type {
  DatabaseSelection,
  DatabaseProvider,
} from "./scaffold-database-lib";
import {
  mapWranglerEnvironments,
  readWranglerConfig,
  setKeys,
  type JsonObject,
} from "./wrangler-config";
const EnvironmentSchema = Schema.Literals(["local", "staging", "prod"]);
export type Environment = typeof EnvironmentSchema.Type;
export const isEnvironment = Schema.is(EnvironmentSchema);
const NativeAuthSchema = Schema.Literals(["none", "api-key", "mtls"]);
export const isNativeAuth = Schema.is(NativeAuthSchema);
const NativeConfigurationSchema = Schema.Struct({
  address: Schema.String,
  namespace: Schema.String,
  tls: Schema.Boolean,
  auth: NativeAuthSchema,
  dispatcherUrl: Schema.String,
  apiUrl: Schema.String,
  queuePrefix: Schema.String,
  recoverySeconds: Schema.Number,
});
export interface NativeConfiguration {
  address: string;
  namespace: string;
  tls: boolean;
  auth: typeof NativeAuthSchema.Type;
  dispatcherUrl: string;
  apiUrl: string;
  queuePrefix: string;
  recoverySeconds: number;
}
export interface ExecutionConfiguration {
  version: 1;
  temporal: boolean | null;
  environments: Partial<Record<Environment, NativeConfiguration>>;
}
const decodeExecution = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      temporal: Schema.NullOr(Schema.Boolean),
      environments: Schema.Struct({
        local: Schema.optionalKey(NativeConfigurationSchema),
        staging: Schema.optionalKey(NativeConfigurationSchema),
        prod: Schema.optionalKey(NativeConfigurationSchema),
      }),
    }),
  ),
);
export const emptyExecution = (): ExecutionConfiguration => ({
  version: 1,
  temporal: null,
  environments: {},
});
export async function readExecution(
  root: string,
): Promise<ExecutionConfiguration> {
  let text: string;
  try {
    text = await readFile(join(root, "execution.config.json"), "utf8");
  } catch (error) {
    if (causeCode(error) === "ENOENT") return emptyExecution();
    throw error;
  }
  const value = decodeExecution(text);
  if (Option.isNone(value)) throw new Error("Invalid execution.config.json");
  return {
    version: value.value.version,
    temporal: value.value.temporal,
    environments: { ...value.value.environments },
  };
}
export function resolveSetup(
  database: DatabaseSelection,
  execution: ExecutionConfiguration,
  flags: { database?: DatabaseProvider; temporal?: boolean },
) {
  const selected = flags.database ?? database.decision;
  const temporal = flags.temporal ?? execution.temporal;
  return {
    database: selected,
    temporal,
    missing: [
      ...(!selected ? ["database"] : []),
      ...(temporal === null ? ["temporal"] : []),
    ],
  };
}
export function setupChecklist(
  database: DatabaseProvider,
  temporal: boolean,
): string[] {
  return [
    database === "postgres"
      ? "For local Postgres run pnpm infra:ensure to provision shared infrastructure, worktree schemas and migrations. Configure explicit deployed origins and Hyperdrive IDs for staging/prod (docs/WORKTREES.md, docs/DATABASE.md)."
      : "For local D1 run pnpm infra:ensure to prepare isolated bindings, shared KV/R2 and migrations. Provision remote bindings separately (docs/WORKTREES.md, docs/DATABASE.md).",
    "Local infra:ensure applies migrations. Use the explicitly selected staging/prod migration command for deployed databases.",
    ...(temporal
      ? [
          "Use an externally provisioned Temporal namespace. Configure endpoint, TLS and authentication; this repository does not create the Temporal service.",
          database === "postgres"
            ? "Local native workers reuse managed worktree Postgres connections. Native staging/prod hosts need direct/session URLs; never LISTEN through Hyperdrive or a transaction pooler."
            : "Provide the dispatcher HTTPS URL, shared bridge secret and API URL; provision the native Queue and its dead letter queue.",
          "Populate the referenced 1Password fields in .env.temporal.dev/staging/prod. Upload NATIVE_BRIDGE_SECRET to API and jobs Workers; keep Temporal and direct Postgres credentials on native hosts.",
          "Start the persistent API/jobs runtime (op run --env-file=.env.temporal.dev -- pnpm dev locally), pnpm native:dispatcher and one process each for pnpm native:rendering and pnpm native:agent-runtime. Then run pnpm run setup doctor --connect under op run.",
          "Run pnpm run setup smoke --target rendering, then --target agent-runtime. Supply tenant credentials for --tenant end-to-end credit/dispatch checks.",
        ]
      : []),
    "Configure app authentication/provider secrets, provision explicit environments, then deploy and verify (docs/DEPLOYMENT.md).",
  ];
}
export function validateNative(
  configuration: NativeConfiguration,
  environment: Environment,
): string[] {
  const errors: string[] = [];
  if (!/^[a-zA-Z0-9.:[\]-]+:\d+$/.test(configuration.address))
    errors.push("Temporal address must be host:port");
  if (
    !configuration.namespace ||
    !/^[a-zA-Z0-9_.-]+$/.test(configuration.queuePrefix)
  )
    errors.push("Set namespace and a safe queue prefix");
  if (
    !["none", "api-key", "mtls"].includes(configuration.auth) ||
    typeof configuration.tls !== "boolean"
  )
    errors.push("Choose authentication and TLS");
  if (configuration.auth !== "none" && !configuration.tls)
    errors.push("Temporal credentials require TLS");
  for (const [name, value] of [
    ["dispatcherUrl", configuration.dispatcherUrl],
    ["apiUrl", configuration.apiUrl],
  ]) {
    try {
      const url = new URL(value);
      if (
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.protocol !== "https:" &&
          !(
            environment === "local" &&
            url.protocol === "http:" &&
            ["localhost", "127.0.0.1"].includes(url.hostname)
          ))
      )
        errors.push(`${name} must be HTTPS (loopback HTTP is allowed locally)`);
    } catch {
      errors.push(`Set a valid ${name}`);
    }
  }
  if (
    !Number.isSafeInteger(configuration.recoverySeconds) ||
    configuration.recoverySeconds < 60
  )
    errors.push("Recovery interval must be at least 60 seconds");
  return errors;
}
const ExecutionBindings = Schema.Struct({
  name: Schema.String,
  vars: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  workflows: Schema.optionalKey(Schema.Array(Schema.JsonObject)),
  queues: Schema.optionalKey(Schema.JsonObject),
});
const decodeExecutionBindings = Schema.decodeUnknownSync(ExecutionBindings);
const decodeQueues = Schema.decodeUnknownSync(
  Schema.Struct({
    producers: Schema.optionalKey(Schema.Array(Schema.JsonObject)),
    consumers: Schema.optionalKey(Schema.Array(Schema.JsonObject)),
  }),
);
export async function syncExecution(
  root: string,
  execution: ExecutionConfiguration,
  provider: DatabaseProvider,
) {
  for (const app of ["api", "worker"]) {
    const path = join(root, `apps/${app}/wrangler.jsonc`);
    const config = await readWranglerConfig(path);
    const workerName = decodeExecutionBindings(config).name.replace(/-api$/, "-worker");
    const next = mapWranglerEnvironments(config, (environment, resource): JsonObject => {
      const settings = isEnvironment(environment)
        ? execution.environments[environment]
        : undefined;
      const bindings = decodeExecutionBindings(resource);
      const base = bindings.name.replace(/-(api|worker)(-(staging|prod))?$/, "");
      const suffix = environment === "local" ? "" : `-${environment}`;
      const dispatchQueue =
        execution.temporal === true && provider === "d1"
          ? `${base}${suffix}-native-dispatch`
          : undefined;
      const queues = bindings.queues ?? { producers: [] };
      const { producers = [], consumers } = decodeQueues(queues);
      const consumer =
        dispatchQueue !== undefined && app === "worker"
          ? [
              {
                queue: dispatchQueue,
                max_batch_size: 5,
                max_retries: 5,
                dead_letter_queue: `${dispatchQueue}-dlq`,
                max_concurrency: 2,
              },
            ]
          : [];
      return setKeys(resource, {
        vars: {
          ...bindings.vars,
          TEMPORAL_ENABLED: execution.temporal === true ? "true" : "false",
          NATIVE_TRANSPORT: provider === "postgres" ? "postgres" : "queue",
          NATIVE_DISPATCH_QUEUE: dispatchQueue ?? "",
          NATIVE_DISPATCHER_URL: settings?.dispatcherUrl ?? "",
        },
        workflows: [
          ...(bindings.workflows ?? []).filter(
            (entry) => entry["binding"] !== "NATIVE_JOBS",
          ),
          {
            binding: "NATIVE_JOBS",
            name: `${base}${suffix}-native-jobs`,
            class_name: "NativeJobWorkflow",
            ...(app === "api" ? { script_name: workerName + suffix } : {}),
          },
        ],
        queues: setKeys(queues, {
          producers: [
            ...producers.filter((entry) => entry["binding"] !== "NATIVE_DISPATCH"),
            ...(dispatchQueue !== undefined
              ? [{ binding: "NATIVE_DISPATCH", queue: dispatchQueue }]
              : []),
          ],
          consumers:
            consumers === undefined && consumer.length === 0
              ? undefined
              : [
                  ...(consumers ?? []).filter((entry) => {
                    const queue = entry["queue"];
                    return !(typeof queue === "string" && queue.endsWith("-native-dispatch"));
                  }),
                  ...consumer,
                ],
        }),
      });
    });
    await writeFile(path, JSON.stringify(next, null, 2) + "\n");
  }
  await writeFile(
    join(root, "execution.config.json"),
    JSON.stringify(execution, null, 2) + "\n",
  );
  const path = join(root, "AGENTS.md");
  let agents = await readFile(path, "utf8");
  const block = `<!-- execution:decision:start -->\nTemporal decision: ${execution.temporal === null ? "undecided" : execution.temporal ? "enabled" : "disabled"}.\nWorker types when enabled: rendering, agent-runtime. Temporal service is externally provisioned.\n<!-- execution:decision:end -->`;
  agents = agents.includes("<!-- execution:decision:start -->")
    ? agents.replace(
        /<!-- execution:decision:start -->[\s\S]*?<!-- execution:decision:end -->/,
        block,
      )
    : agents + "\n## Native execution choice\n\n" + block + "\n";
  await writeFile(path, agents);
}

export function mergeSecretTemplate(existing: string, references: string[]) {
  if (
    existing
      .split("\n")
      .some(
        (line) =>
          line.trim() &&
          !line.trim().startsWith("#") &&
          !/^[A-Z][A-Z0-9_]*=op:\/\//.test(line),
      )
  )
    throw new Error("Secret templates must contain only op:// references");
  const additions = references.filter(
    (line) =>
      !existing
        .split("\n")
        .some((old) => old.startsWith(line.split("=")[0] + "=")),
  );
  return (
    existing +
    (existing && !existing.endsWith("\n") ? "\n" : "") +
    additions.join("\n") +
    (additions.length ? "\n" : "")
  );
}

const runInteractivePrompt = <A>(prompt: Prompt.Prompt<A>): Promise<A> =>
  Prompt.run(prompt)
    .pipe(
      Effect.result,
      Effect.provide(NodeServices.layer),
      Effect.runPromise,
    )
    .then((result) => {
    if (result._tag === "Success") return result.success;
    console.error("Setup cancelled. No configuration was changed.");
    process.exit(130);
  });

/** Interactive Effect 4 CLI prompts for human setup; agents pass explicit flags. */
export const setupPrompts = {
  intro: () => {
    console.log("Project setup");
  },
  database(): Promise<DatabaseProvider> {
    return runInteractivePrompt(
      Prompt.Select({
        message: "Which application database?",
        choices: [
          {
            value: "postgres" as const,
            title: "Postgres via Hyperdrive",
            description: "Direct connections on native hosts",
          },
          {
            value: "d1" as const,
            title: "Cloudflare D1",
          },
        ],
      }),
    );
  },
  observability(environment: string): Promise<string> {
    const choices =
      environment === "local"
        ? [
            { value: "console", title: "Console" },
            {
              value: "local",
              title: "Local Collector + Prometheus/Jaeger/Loki",
            },
            { value: "off", title: "Disable export" },
          ]
        : [
            {
              value: "gcp",
              title: "GCP via a Collector on your own hardware (recommended)",
            },
            { value: "off", title: "Disable export explicitly" },
          ];
    return runInteractivePrompt(
      Prompt.Select({
        message: "Observability backend",
        choices,
      }),
    );
  },
  temporal(): Promise<boolean> {
    return runInteractivePrompt(
      Prompt.Confirm({
        message:
          "Enable rendering and agent-runtime workers with an existing Temporal service?",
        initial: false,
      }),
    );
  },
  environment(): Promise<Environment> {
    return runInteractivePrompt(
      Prompt.Select({
        message: "Which environment are you configuring?",
        choices: [
          { value: "local" as const, title: "Local" },
          { value: "staging" as const, title: "Staging" },
          { value: "prod" as const, title: "Production" },
        ],
      }),
    );
  },
  async field(flag: string, message: string, defaultValue = ""): Promise<string> {
    const choices =
      flag === "--tls"
        ? ["yes", "no"]
        : flag === "--auth"
          ? ["none", "api-key", "mtls"]
          : undefined;
    if (choices) {
      return runInteractivePrompt(
        Prompt.Select({
          message,
          choices: choices.map((value) => ({ value, title: value })),
        }),
      );
    }
    const value = await runInteractivePrompt(
      Prompt.String({
        message,
        ...(defaultValue ? { default: defaultValue } : {}),
        validate: (input) =>
          input.trim().length > 0
            ? Effect.succeed(input.trim())
            : Effect.fail("Provide a value"),
      }),
    );
    return value.trim();
  },
  complete(steps: string[]) {
    console.log("\nSetup checklist:");
    for (const [index, step] of steps.entries()) {
      console.log(`${index + 1}. ${step}`);
    }
    console.log(
      "\nChoices saved. Run pnpm run setup doctor to check readiness.",
    );
  },
};
