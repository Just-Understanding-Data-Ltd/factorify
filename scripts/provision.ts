import selection from "../database.config.json";
import { postgresConnection } from "./postgres-connections";
import { readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { project } from "../project.config";
const target = process.argv[2];
if (!target || !["staging", "prod"].includes(target))
  throw new Error("Usage: pnpm provision staging|prod");
const apiPath = "apps/api/wrangler.jsonc";
const api = JSON.parse(await readFile(apiPath, "utf8"));
if (!api.env?.[target])
  throw new Error("Run scaffold:project first to create environment bindings");
const environment = api.env[target];
const accountId =
  process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ||
  (typeof environment.account_id === "string"
    ? environment.account_id.trim()
    : "") ||
  (typeof api.account_id === "string" ? api.account_id.trim() : "");
if (!accountId)
  throw new Error(
    "CLOUDFLARE_ACCOUNT_ID is required for Cloudflare provisioning. Set CLOUDFLARE_ACCOUNT_ID or configure account_id in apps/api/wrangler.jsonc.",
  );
const run = async (args: string[]) => {
  try {
    return (
      await promisify(execFile)("pnpm", ["exec", "wrangler", ...args], {
        env: {
          ...process.env,
          CLOUDFLARE_ACCOUNT_ID: accountId,
        },
        maxBuffer: 4 * 1024 * 1024,
      })
    ).stdout;
  } catch {
    throw new Error(
      "Cloudflare provisioning failed. Inspect existing resources before retrying.",
    );
  }
};
const save = () => writeFile(apiPath, JSON.stringify(api, null, 2) + "\n");
for (const database of environment.d1_databases ?? []) {
  if (!database.database_id.startsWith("00000000-")) continue;
  const output = await run([
    "d1",
    "create",
    database.database_name,
    "--config",
    apiPath,
    "--env",
    target,
  ]);
  const id = /"database_id"\s*:\s*"([a-f0-9-]+)"/.exec(output)?.[1];
  if (!id)
    throw new Error(
      "D1 was created but its id was not returned. Inspect wrangler d1 list before retrying.",
    );
  database.database_id = id;
  await save();
  console.log(`Created ${database.database_name}`);
}
if (selection.provider === "postgres")
  for (const database of environment.hyperdrive ?? []) {
    if (!/^0{31}[123]$/.test(database.id)) continue;
    const name = `${project.slug}-${target}-${database.binding.toLowerCase().replaceAll("_", "-")}`;
    const output = await run([
      "hyperdrive",
      "create",
      name,
      "--connection-string",
      postgresConnection(database.binding, target),
      "--caching-disabled",
      "--config",
      apiPath,
      "--env",
      target,
    ]);
    const id = /"id"\s*:\s*"([a-f0-9]{32})"/.exec(output)?.[1];
    if (!id)
      throw new Error(
        "Hyperdrive was created but its ID was not returned. Inspect wrangler hyperdrive list before retrying.",
      );
    database.id = id;
    await save();
    console.log(`Created Hyperdrive ${name}`);
  }
// These commands are explicit provisioning steps. A failed command stops the run.
const configuredWorker = JSON.parse(
  await readFile("apps/worker/wrangler.jsonc", "utf8"),
).env[target];
const queues = new Set<string>(
  configuredWorker.queues.consumers.flatMap(
    (q: { queue: string; dead_letter_queue: string }) => [
      q.dead_letter_queue,
      q.queue,
    ],
  ),
);
for (const queue of queues) await run(["queues", "create", queue]);
for (const bucket of environment.r2_buckets)
  await run(["r2", "bucket", "create", bucket.bucket_name]);
for (const namespace of environment.kv_namespaces) {
  if (namespace.id !== "00000000000000000000000000000001") continue;
  const output = await run([
    "kv",
    "namespace",
    "create",
    `${project.slug}-${target}-cache`,
  ]);
  const id = /"id"\s*:\s*"([a-f0-9]{32})"/.exec(output)?.[1];
  if (!id) throw new Error("KV id not returned");
  namespace.id = id;
  await save();
}
const workerPath = "apps/worker/wrangler.jsonc";
const worker = JSON.parse(await readFile(workerPath, "utf8"));
for (const binding of [
  "d1_databases",
  "hyperdrive",
  "r2_buckets",
  "kv_namespaces",
]) {
  if (environment[binding]) worker.env[target][binding] = environment[binding];
  else delete worker.env[target][binding];
}
await writeFile(workerPath, JSON.stringify(worker, null, 2) + "\n");
console.log(
  `Provisioned ${target}. Create ${project.slug}-services/${target} in 1Password and populate its secret fields before deployment.`,
);
