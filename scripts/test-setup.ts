import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll } from "vitest";
import type { PlatformEnv } from "@tx-agent-kit/runtime";
import { env as platformEnv } from "cloudflare:workers";
import { databaseTestRuntime } from "@tx-agent-kit/runtime/testing";
import selection from "../database.config.json";
declare global {
  namespace Cloudflare {
    interface Env extends PlatformEnv {
      CONTROL_MIGRATIONS: D1Migration[];
      TENANT_MIGRATIONS: D1Migration[];
    }
  }
}
let d1Migrated = false;
beforeAll(async () => {
  databaseTestRuntime.ensureOpen();
  if (selection.provider === "d1" && !d1Migrated) {
    d1Migrated = true;
    for (const [database, migrations] of [
      [platformEnv.CONTROL_DB, platformEnv.CONTROL_MIGRATIONS],
      [platformEnv.SHARD_0, platformEnv.TENANT_MIGRATIONS],
      [platformEnv.SHARD_1, platformEnv.TENANT_MIGRATIONS],
    ] as const) {
      if (!isD1(database)) throw new Error("Expected a D1 binding");
      await applyD1Migrations(database, migrations);
    }
  }
});

function isD1(
  binding: PlatformEnv["CONTROL_DB"],
): binding is PlatformEnv["CONTROL_DB"] & D1Database {
  return ["prepare", "batch", "exec", "withSession", "dump"].every(
    (key) => key in binding && typeof Reflect.get(binding, key) === "function",
  );
}
