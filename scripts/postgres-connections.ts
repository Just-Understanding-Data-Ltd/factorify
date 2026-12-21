import {
  readWorktreePostgres,
  ensureWorktreePostgres,
} from "./worktree/postgres";
import { readDatabaseSelection } from "./scaffold-database-lib";
export const postgresBindings = ["CONTROL_DB", "SHARD_0", "SHARD_1"] as const;
export const connectionVariable = (binding: string, target = "local") =>
  target === "local"
    ? `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`
    : `POSTGRES_${binding}_URL`;
export function postgresConnection(binding: string, target = "local"): string {
  const value = process.env[connectionVariable(binding, target)];
  if (!value || !/^postgres(?:ql)?:\/\//.test(value))
    throw new Error(
      `Set ${connectionVariable(binding, target)} to a Postgres connection URL. See docs/DATABASE.md.`,
    );
  return value;
}
export async function resolveLocalPostgres(root: string, provision = false) {
  if ((await readDatabaseSelection(root)).provider !== "postgres")
    return undefined;
  const owned = provision
    ? await ensureWorktreePostgres(root)
    : await readWorktreePostgres(root);
  if (!owned)
    throw new Error(
      "Run pnpm infra:ensure to create this worktree's local Postgres schemas",
    );
  return owned.urls;
}
export async function configureLocalPostgres(root: string) {
  const urls = await resolveLocalPostgres(root, true);
  if (!urls) return {};
  for (const binding of postgresBindings) {
    process.env[connectionVariable(binding)] = urls[binding];
    process.env[`POSTGRES_${binding}_URL`] = urls[binding];
  }
  return urls;
}
