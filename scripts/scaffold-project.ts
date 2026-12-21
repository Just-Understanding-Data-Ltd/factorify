import { cp, readFile, writeFile, access } from "node:fs/promises";
import { resolve, relative } from "node:path";
import { causeCode } from "@tx-agent-kit/local-runtime/errors";
import { scaffoldDatabase } from "./scaffold-database-lib";
import {
  decodeResources,
  decodeSavedBindings,
  readWranglerConfig,
  wranglerEnvironments,
  type Resources,
} from "./wrangler-config";
import { project } from "../project.config";
import { command } from "./process";
const [name, domain, ...flags] = process.argv.slice(2);
if (
  !name ||
  !/^[a-z][a-z0-9-]{2,40}$/.test(name) ||
  !domain ||
  !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain)
)
  throw new Error(
    "Usage: pnpm scaffold:project <name> <domain> [--out /absolute/path] [--database d1|postgres]",
  );
const databaseOption = flags.includes("--database")
  ? flags[flags.indexOf("--database") + 1]
  : undefined;
if (
  flags.includes("--database") &&
  !["d1", "postgres"].includes(databaseOption ?? "")
)
  throw new Error("Expected --database d1|postgres");
const source = process.cwd();
const destination = resolve(
  flags[flags.indexOf("--out") + 1] && flags.includes("--out")
    ? flags[flags.indexOf("--out") + 1]
    : `../${name}`,
);
if (destination === source || destination.startsWith(source + "/"))
  throw new Error("Destination must be outside the template");
try {
  await access(destination);
  throw new Error("Destination already exists");
} catch (error) {
  if (
    !(error instanceof Error) ||
    !("code" in error) ||
    error.code !== "ENOENT"
  )
    throw error;
}
await cp(source, destination, {
  recursive: true,
  verbatimSymlinks: true,
  filter: (path) =>
    !relative(source, path)
      .split("/")
      .some(
        (part) =>
          [
            "node_modules",
            ".worktrees",
            "database.bindings.local.json",
            ".git",
            ".tx",
            "state",
            "dist",
            ".wrangler",
            "test-results",
            "playwright-report",
          ].includes(part) ||
          part === ".env" ||
          part.startsWith(".dev.vars") ||
          part.startsWith(".env.temporal."),
      ),
});
await writeFile(
  resolve(destination, "project.config.ts"),
  `export const project = ${JSON.stringify(
    {
      ...project,
      name: name
        .split("-")
        .map((w) => w[0].toUpperCase() + w.slice(1))
        .join(" "),
      slug: name,
      domain,
      supportEmail: `support@${domain}`,
    },
    null,
    2,
  )} as const;\n`,
);
const rootPackage = JSON.parse(
  await readFile(resolve(destination, "package.json"), "utf8"),
);
rootPackage.name = name;
await writeFile(
  resolve(destination, "package.json"),
  JSON.stringify(rootPackage, null, 2) + "\n",
);
for (const app of ["api", "worker", "mcp"]) {
  const path = resolve(destination, `apps/${app}/wrangler.jsonc`);
  const config = JSON.parse(await readFile(path, "utf8"));
  config.name = `${name}-${app}`;
  for (const resource of config.d1_databases ?? [])
    resource.database_name = resource.database_name.replace(project.slug, name);
  for (const resource of config.queues?.producers ?? [])
    resource.queue = resource.queue.replace(project.slug, name);
  for (const resource of config.queues?.consumers ?? []) {
    resource.queue = resource.queue.replace(project.slug, name);
    resource.dead_letter_queue = resource.dead_letter_queue.replace(
      project.slug,
      name,
    );
  }
  for (const resource of config.workflows ?? [])
    resource.name = resource.name.replace(project.slug, name);
  for (const resource of config.r2_buckets ?? [])
    resource.bucket_name = resource.bucket_name.replace(project.slug, name);
  for (const resource of config.services ?? [])
    resource.service = resource.service.replace(project.slug, name);
  config.env = {};
  for (const environment of ["staging", "prod"]) {
    const env = {
      ...structuredClone(config),
      name: `${name}-${app}-${environment}`,
      vars: {
        ...config.vars,
        ENVIRONMENT: environment,
        APP_URL:
          environment === "staging"
            ? `https://staging.${domain}`
            : `https://${domain}`,
      },
    };
    delete env.env;
    delete env.$schema;
    delete env.main;
    delete env.compatibility_date;
    delete env.compatibility_flags;
    for (const resource of env.d1_databases ?? [])
      resource.database_name = `${name}-${environment}-${resource.binding === "CONTROL_DB" ? "control" : resource.binding.toLowerCase().replace("_", "-")}`;
    if (env.queues)
      env.queues = {
        producers: env.queues.producers.map(
          (q: { binding: string; queue: string }) => ({
            ...q,
            queue: `${name}-${environment}-${q.binding === "NATIVE_DISPATCH" ? "native-dispatch" : "jobs"}`,
          }),
        ),
        ...(env.queues.consumers
          ? {
              consumers: env.queues.consumers.map(
                (q: { queue: string; dead_letter_queue: string }) => ({
                  ...q,
                  queue: `${name}-${environment}-${q.queue.endsWith("-native-dispatch") ? "native-dispatch" : "jobs"}`,
                  dead_letter_queue: `${name}-${environment}-${q.queue.endsWith("-native-dispatch") ? "native-dispatch-dlq" : "dlq"}`,
                }),
              ),
            }
          : {}),
      };
    if (env.workflows)
      env.workflows = env.workflows.map((w: { name: string }) => ({
        ...w,
        name: w.name + "-" + environment,
      }));
    if (env.r2_buckets)
      env.r2_buckets = env.r2_buckets.map((b: { bucket_name: string }) => ({
        ...b,
        bucket_name: `${name}-${environment}-files`,
      }));
    if (env.services)
      env.services = env.services.map((s: { service: string }) => ({
        ...s,
        service: s.service + "-" + environment,
      }));
    if (app === "api") {
      env.routes = [
        {
          pattern: environment === "staging" ? `staging.${domain}` : domain,
          custom_domain: true,
        },
      ];
      env.workers_dev = false;
    }
    config.env[environment] = env;
  }
  await writeFile(path, JSON.stringify(config, null, 2) + "\n");
}
for (const environment of ["staging", "prod"])
  await writeFile(
    resolve(destination, `.env.${environment}`),
    [
      "AUTH_SECRET",
      "STRIPE_PUBLISHABLE_KEY",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "RESEND_API_KEY",
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
    ]
      .map((field) => `${field}=op://${name}-services/${environment}/${field}`)
      .join("\n") + "\n",
  );
// The template preset is not the new project's user decision.
await writeFile(
  resolve(destination, "execution.config.json"),
  JSON.stringify({ version: 1, temporal: null, environments: {} }, null, 2) +
    "\n",
);

const cachedPath = resolve(destination, "database/bindings.json");
try {
  const cached: Record<string, Record<string, Resources>> = {};
  for (const [app, environments] of Object.entries(
    decodeSavedBindings(await readFile(cachedPath, "utf8")),
  ))
    cached[app] = Object.fromEntries(
      Object.entries(environments).map(([environment, resources]) => [
        environment,
        resources.d1_databases
          ? {
              ...resources,
              d1_databases: resources.d1_databases.map((db) => ({
                ...db,
                database_name: db["database_name"].replace(project.slug, name),
              })),
            }
          : resources,
      ]),
    );
  // Environment copies are new resources. Do not inherit template deployment IDs.
  for (const app of ["api", "worker"]) {
    const config = await readWranglerConfig(
      resolve(destination, `apps/${app}/wrangler.jsonc`),
    );
    const cachedForApp = (cached[app] ??= {});
    for (const [environment, settings] of wranglerEnvironments(config)) {
      const { d1_databases } = decodeResources(settings);
      const merged: Resources = {
        ...cachedForApp[environment],
        ...(d1_databases ? { d1_databases } : {}),
      };
      cachedForApp[environment] = {
        ...merged,
        d1_databases:
          merged.d1_databases ??
          ["CONTROL_DB", "SHARD_0", "SHARD_1"].map((binding, index) => ({
            binding,
            database_name: `${name}-${environment}-${binding === "CONTROL_DB" ? "control" : binding.toLowerCase().replaceAll("_", "-")}`,
            database_id: `00000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}`,
            migrations_dir: `../../packages/db/migrations/d1/${binding === "CONTROL_DB" ? "control" : "tenant"}`,
            migrations_pattern: `../../packages/db/migrations/d1/${binding === "CONTROL_DB" ? "control" : "tenant"}/**/migration.sql`,
          })),
        // A new project provisions its own Hyperdrive resources.
        hyperdrive: ["CONTROL_DB", "SHARD_0", "SHARD_1"].map((binding, index) => ({
          binding,
          id: String(index + 1).padStart(32, "0"),
        })),
      };
    }
  }
  await writeFile(cachedPath, JSON.stringify(cached, null, 2) + "\n");
} catch (error) {
  if (causeCode(error) !== "ENOENT") throw error;
}
for (const environment of ["dev", "staging", "prod"]) {
  const fields = ["CONTROL_DB", "SHARD_0", "SHARD_1"];
  await writeFile(
    resolve(destination, `.env.postgres.${environment}`),
    fields
      .map(
        (binding) =>
          `${environment === "dev" ? "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_" + binding : "POSTGRES_" + binding + "_URL"}=op://${name}-services/${environment}/${binding}_URL`,
      )
      .join("\n") + "\n",
  );
}
const selection = JSON.parse(
  await readFile(resolve(destination, "database.config.json"), "utf8"),
);
await scaffoldDatabase(
  destination,
  databaseOption ?? selection.provider,
  !!databaseOption,
);
await command("git", ["init", "--initial-branch=main"], destination);
console.log(
  `Created ${destination}. Next: pnpm install, pnpm run setup, then configure the selected database and run pnpm cli org list. Remote resources: pnpm provision staging, then pnpm deploy:staging.`,
);
