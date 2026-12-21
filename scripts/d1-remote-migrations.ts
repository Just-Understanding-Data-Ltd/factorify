import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  glob,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { Schema } from "effect";
import { readWranglerConfig } from "./wrangler-config";

export interface D1Migration {
  name: string;
  sql: string;
}
/** D1 file import is atomic and preserves trigger bodies, unlike the remote query splitter. */
export function remoteMigrationBundle(
  migrations: readonly D1Migration[],
  applied: readonly string[],
) {
  const names = new Set<string>();
  for (const migration of migrations) {
    if (names.has(migration.name))
      throw new Error("Duplicate D1 migration name");
    names.add(migration.name);
  }
  return migrations
    .filter((migration) => !applied.includes(migration.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(
      ({ name, sql }) =>
        `${sql}\nINSERT INTO d1_migrations (name) VALUES ('${name.replaceAll("'", "''")}');\n`,
    )
    .join("\n");
}
const QueryResults = Schema.Array(
  Schema.Struct({
    results: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
);
const decodeD1Config = Schema.decodeUnknownSync(
  Schema.Struct({
    account_id: Schema.optionalKey(Schema.String),
    env: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          account_id: Schema.optionalKey(Schema.String),
          d1_databases: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                binding: Schema.String,
                database_id: Schema.String,
                migrations_dir: Schema.String,
                migrations_pattern: Schema.optionalKey(Schema.String),
              }),
            ),
          ),
        }),
      ),
    ),
  }),
);
export async function migrateRemoteD1(
  binding: string,
  target: "staging" | "prod",
  configPath = "apps/api/wrangler.jsonc",
) {
  const config = decodeD1Config(await readWranglerConfig(configPath));
  const database = config.env?.[target]?.d1_databases?.find(
    (db) => db.binding === binding,
  );
  if (!database || database.database_id.startsWith("00000000-"))
    throw new Error(
      "Provision the selected remote D1 binding before migration",
    );
  const args = [
    "exec",
    "wrangler",
    "d1",
    "execute",
    binding,
    "--remote",
    "--config",
    configPath,
    "--env",
    target,
  ];
  const accountId =
    process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ||
    config.env?.[target]?.account_id?.trim() ||
    config.account_id?.trim();
  if (!accountId)
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID is required for remote D1 migrations. Set CLOUDFLARE_ACCOUNT_ID or configure account_id in wrangler.jsonc.",
    );
  const environment = {
    ...process.env,
    CLOUDFLARE_ACCOUNT_ID: accountId,
  };
  const result = await promisify(execFile)(
    "pnpm",
    [
      ...args,
      "--command",
      "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL); SELECT name FROM d1_migrations;",
      "--json",
    ],
    {
      maxBuffer: 4 * 1024 * 1024,
      env: environment,
    },
  );
  const applied = Schema.decodeUnknownSync(QueryResults)(
    JSON.parse(result.stdout),
  ).flatMap((batch) => batch.results.map((row) => row.name));
  const directory = resolve(dirname(configPath), database.migrations_dir);
  const pattern =
    database.migrations_pattern ?? join(database.migrations_dir, "*.sql");
  const migrations: D1Migration[] = [];
  for await (const path of glob(pattern, {
    cwd: dirname(resolve(configPath)),
  })) {
    const absolute = resolve(dirname(configPath), path);
    migrations.push({
      name: relative(directory, absolute).replaceAll("\\", "/"),
      sql: await readFile(absolute, "utf8"),
    });
  }
  if (!migrations.length)
    throw new Error("No D1 migration files matched the configured pattern");
  const sql = remoteMigrationBundle(migrations, applied);
  if (!sql) {
    console.log(`No remote D1 migrations to apply: ${binding}`);
    return;
  }
  await mkdir("state", { recursive: true });
  const scratch = await mkdtemp(join(resolve("state"), "d1-migrations-"));
  try {
    const path = join(scratch, "pending.sql");
    await writeFile(path, sql, { mode: 0o600 });
    const applied = await promisify(execFile)(
      "pnpm",
      [...args, "--file", path, "--yes"],
      {
        env: environment,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    console.log(applied.stdout);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
