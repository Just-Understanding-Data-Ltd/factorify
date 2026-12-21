import { command } from "./process";
import { readDatabaseSelection } from "./scaffold-database-lib";
import { configureLocalPostgres, postgresBindings, postgresConnection } from "./postgres-connections";
import { join } from "node:path";
import { migratePostgres } from "./postgres-migrations";
import { migrateRemoteD1 } from "./d1-remote-migrations";
const rawTarget = process.argv[2] ?? "local";
if (rawTarget !== "local" && rawTarget !== "staging" && rawTarget !== "prod")
  throw new Error("Expected local, staging or prod");
const target = rawTarget;
const { provider } = await readDatabaseSelection(process.cwd());
if (provider === "d1") {
  for (const binding of postgresBindings) {
    if (target !== "local") {
      await migrateRemoteD1(binding, target);
      continue;
    }
    await command("pnpm", [
      "exec",
      "wrangler",
      "d1",
      "migrations",
      "apply",
      binding,
      "--config",
      "apps/api/wrangler.jsonc",
      "--local",
      "--persist-to",
      join(process.cwd(), "state", provider),
    ]);
  }
} else {
  if (target === "local") await configureLocalPostgres(process.cwd());
  for (const binding of postgresBindings) {
    await migratePostgres(
      postgresConnection(binding, target),
      binding === "CONTROL_DB" ? "control" : "tenant",
    );
    console.log(`Applied Postgres migrations: ${binding} (${target})`);
  }
}
