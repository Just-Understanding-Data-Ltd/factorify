import { localStorageBindings } from "../../local-storage";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { DatabaseEnv, EdgeEnv } from "../../env";

export type DatabaseBinding = D1Database;
export type DatabaseClient = DrizzleD1Database;
type ProviderEdgeEnv = EdgeEnv<DatabaseBinding>;
export type PlatformEnv = ProviderEdgeEnv;
export const authDatabaseProvider: "pg" | "sqlite" = "sqlite";

const clients = new WeakMap<DatabaseBinding, DatabaseClient>();

export const connect = (binding: DatabaseBinding): DatabaseClient => {
  const existing = clients.get(binding);
  if (existing) return existing;
  const client = drizzle(binding);
  clients.set(binding, client);
  return client;
};

export const withDatabaseEnv = <A>(
  env: PlatformEnv,
  action: (env: ProviderEdgeEnv) => Promise<A>,
): Promise<A> => action({ ...env, ...localStorageBindings(env) });

export const openDatabaseEnv = (env: PlatformEnv) => ({
  env: { ...env, ...localStorageBindings(env) },
  dispose: async () => {},
});

export const sqlLeastFunction = "MIN";
export const sqlGreatestFunction = "MAX";

export const localDatabaseEnv = (
  env: PlatformEnv,
  _urls: Readonly<Record<string, string>>,
): PlatformEnv => env;

export function openDatabaseBindings(
  _urls: Readonly<Record<"CONTROL_DB" | "SHARD_0" | "SHARD_1", string>>,
): { env: DatabaseEnv<DatabaseBinding>; dispose: () => Promise<void> } {
  throw new Error(
    "D1 native workers use authenticated API operations, not direct database clients",
  );
}
