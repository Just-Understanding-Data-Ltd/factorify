import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { attempt, type EdgeEnv } from "@tx-agent-kit/runtime";
import { Effect } from "effect";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { join } from "node:path";

const root = join(import.meta.dirname, "../../..");
const planes = {
  CONTROL_DB: "control",
  SHARD_0: "tenant",
  SHARD_1: "tenant",
} as const;

/**
 * Migrated in-memory D1 databases for unit tests that need real SQL without
 * the workerd integration pool. Only D1 bindings and plain variables exist;
 * tests must not reach queues, workflows or storage.
 */
export const memoryD1 = (vars: Readonly<Record<string, string>> = {}) => {
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {}",
      compatibilityDate: "2026-09-30",
      d1Databases: Object.keys(planes),
      bindings: { ENVIRONMENT: "staging", DEFAULT_SHARD: "shard-0", ...vars },
    }),
  );
  const dispose = attempt(() => miniflare.dispose());
  return Effect.gen(function* () {
    for (const [binding, plane] of Object.entries(planes)) {
      const database = yield* attempt(() => miniflare.getD1Database(binding));
      const directory = join(root, `packages/db/migrations/d1/${plane}`);
      const migrations = yield* attempt(() =>
        readD1Migrations({
          migrationsDir: directory,
          migrationsPattern: join(directory, "**/migration.sql"),
        }),
      );
      for (const migration of migrations)
        yield* attempt(() =>
          database.batch(
            migration.queries.map((query) => database.prepare(query)),
          ),
        );
    }
    const env = yield* attempt(() => miniflare.getBindings<EdgeEnv>());
    return { env, dispose };
  }).pipe(Effect.onError(() => Effect.ignore(dispose)));
};
