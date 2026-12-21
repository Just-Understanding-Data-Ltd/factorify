import { assert, beforeAll, afterAll, expect, it } from "vitest";
import { Schema } from "effect";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Pool } from "pg";
import { getPlatformProxy } from "wrangler";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { fileURLToPath } from "node:url";
import { git } from "../../../scripts/worktree/lifecycle";
import {
  ensureWorktreeContext,
  type WorktreeContext,
} from "../../../scripts/worktree/context";
import {
  ensureWorktreePostgres,
  readWorktreePostgres,
  removeWorktreePostgres,
} from "../../../scripts/worktree/postgres";
import { migratePostgres } from "../../../scripts/postgres-migrations";
import { configureLocalPostgres } from "../../../scripts/postgres-connections";
import { nativeConfiguration, taskQueue, temporalWorkflowId } from "./config";
import selection from "../../../database.config.json";
import { withNativeDatabase } from "./data";
import { startListener } from "./listener";
import { cancelWorktreeExecutions } from "./worktree-cleanup";
import { localStorageBindings } from "@tx-agent-kit/runtime";
import {
  ensureSharedStorage,
  clearWorktreeStorage,
} from "../../../scripts/worktree/storage";
import { stopSharedInfrastructure } from "../../../scripts/worktree/infra";
const exec = promisify(execFile),
  source = process.cwd();
interface Fixture {
  root: string;
  provider: "postgres" | "d1";
  temporal: boolean;
  context: WorktreeContext;
  postgres?: Awaited<ReturnType<typeof ensureWorktreePostgres>>;
  d1?: Awaited<
    ReturnType<
      typeof getPlatformProxy<{
        CONTROL_DB: D1Database;
        SHARD_0: D1Database;
        SHARD_1: D1Database;
      }>
    >
  >;
  storage: NonNullable<ReturnType<typeof localStorageBindings>>;
}
type PostgresFixture = Fixture & { postgres: NonNullable<Fixture["postgres"]> };
let root: string, temporal: TestWorkflowEnvironment;
const fixtures: Fixture[] = [],
  listeners: Awaited<ReturnType<typeof startListener>>[] = [];
const originalEnvironment = new Map<string, string | undefined>();
const postgresFixtures = () =>
  fixtures.filter(
    (fixture): fixture is PostgresFixture => fixture.postgres !== undefined,
  );
/** The Postgres worktree without Temporal, which the restart and recovery cases share. */
const plainPostgresFixture = () => {
  const fixture = postgresFixtures().find((value) => !value.temporal);
  assert(fixture, "the matrix has a Postgres worktree without Temporal");
  return fixture;
};
const SharedPostgres = Schema.fromJsonString(
  Schema.NullOr(Schema.Struct({ container: Schema.String })),
);
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "edge-hermetic-matrix-"));
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "test@example.test"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(
    join(root, ".gitignore"),
    "state/\n.worktrees/\ndatabase.config.json\nexecution.config.json\n",
  );
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "matrix"]);
  temporal = await TestWorkflowEnvironment.createLocal();
  for (const provider of ["postgres", "d1"] as const)
    for (const enabled of [false, true]) {
      const path = join(root, `.worktrees/${provider}-${enabled}`);
      await git(root, [
        "worktree",
        "add",
        "-b",
        `${provider}-${enabled}`,
        path,
      ]);
      await writeFile(
        join(path, "database.config.json"),
        JSON.stringify({ provider, decision: provider }),
      );
      await writeFile(
        join(path, "execution.config.json"),
        JSON.stringify({
          version: 1,
          temporal: enabled,
          environments: {
            local: {
              address: temporal.connection.options.address,
              namespace: temporal.client.options.namespace,
              tls: false,
              auth: "none",
              dispatcherUrl: "http://127.0.0.1:14311",
              apiUrl: "http://127.0.0.1:8797",
              queuePrefix: "matrix-local",
              recoverySeconds: 3600,
            },
          },
        }),
      );
      const context = await ensureWorktreeContext(path),
        service = await ensureSharedStorage(path);
      const storage = localStorageBindings({
        ENVIRONMENT: "local",
        LOCAL_STORAGE_URL: service.url,
        LOCAL_STORAGE_TOKEN: context.token,
      });
      assert(storage, "local storage bindings exist for a local environment");
      fixtures.push({
        root: path,
        provider,
        temporal: enabled,
        context,
        storage,
      });
    }
  // Cold starts and schema creation race against the same shared server.
  await Promise.all(
    fixtures.map(async (fixture) => {
      if (fixture.provider === "postgres") {
        const pair = await Promise.all([
          ensureWorktreePostgres(fixture.root),
          ensureWorktreePostgres(fixture.root),
        ]);
        expect(pair[0].urls).toEqual(pair[1].urls);
        fixture.postgres = pair[0];
        for (const binding of ["CONTROL_DB", "SHARD_0", "SHARD_1"])
          await migratePostgres(
            fixture.postgres.urls[binding],
            binding === "CONTROL_DB" ? "control" : "tenant",
            source,
          );
      } else {
        const config = join(fixture.root, "state/d1.json");
        await writeFile(
          config,
          JSON.stringify({
            name: `matrix-${fixture.context.id}`,
            compatibility_date: "2026-09-30",
            d1_databases: ["CONTROL_DB", "SHARD_0", "SHARD_1"].map(
              (binding) => ({
                binding,
                database_name: binding.toLowerCase(),
                database_id: binding,
              }),
            ),
          }),
        );
        const d1 = await getPlatformProxy<{
          CONTROL_DB: D1Database;
          SHARD_0: D1Database;
          SHARD_1: D1Database;
        }>({
          configPath: config,
          persist: { path: join(fixture.root, "state/d1/v3") },
          remoteBindings: false,
        });
        fixture.d1 = d1;
        for (const binding of ["CONTROL_DB", "SHARD_0", "SHARD_1"] as const) {
          const plane = binding === "CONTROL_DB" ? "control" : "tenant";
          const migrations = await readD1Migrations({
            migrationsDir: join(source, `packages/db/migrations/d1/${plane}`),
            migrationsPattern: join(
              source,
              `packages/db/migrations/d1/${plane}/**/migration.sql`,
            ),
          });
          for (const migration of migrations)
            await d1.env[binding].batch(
              migration.queries.map((query) => d1.env[binding].prepare(query)),
            );
        }
      }
    }),
  );
});
afterAll(async () => {
  await Promise.all(listeners.map((listener) => listener.close()));
  await Promise.all(fixtures.map((fixture) => fixture.d1?.dispose()));
  for (const fixture of fixtures)
    if (fixture.postgres) await removeWorktreePostgres(fixture.root);
  if (root) {
    await stopSharedInfrastructure(root);
    const server = Schema.decodeUnknownSync(SharedPostgres)(
      await readFile(join(root, "state/shared/postgres.json"), "utf8").catch(
        () => "null",
      ),
    );
    if (server) await exec("docker", ["rm", "-v", server.container]);
    await rm(root, { recursive: true, force: true });
  }
  await temporal?.teardown();
  for (const [name, value] of originalEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
it("runs the four configurations concurrently with distinct databases, cache keys and storage objects", async () => {
  expect(fixtures).toHaveLength(4);
  expect(new Set(fixtures.map((fixture) => fixture.context.prefix)).size).toBe(
    4,
  );
  expect(
    new Set(fixtures.flatMap((fixture) => Object.values(fixture.context.ports)))
      .size,
  ).toBe(12);
  const postgres = postgresFixtures();
  expect(postgres[0].postgres.container).toBe(postgres[1].postgres.container);
  expect(postgres[0].postgres.schema).not.toBe(postgres[1].postgres.schema);
  await Promise.all(
    fixtures.map(async (fixture) => {
      await fixture.storage.KV.put("same", fixture.context.id);
      await fixture.storage.BUCKET.put("same", fixture.context.id);
      const sql =
        "INSERT INTO domain_events(id,tenant_id,type,payload,created_at) VALUES ('same','same','native.requested',?,1)";
      if (fixture.postgres) {
        const pool = new Pool({
          connectionString: fixture.postgres.urls.SHARD_0,
        });
        try {
          await pool.query(sql.replace("?", "$1"), [
            JSON.stringify({ owner: fixture.context.id }),
          ]);
        } finally {
          await pool.end();
        }
      } else {
        assert(fixture.d1, "a D1 worktree has a platform proxy");
        await fixture.d1.env.SHARD_0.prepare(sql)
          .bind(JSON.stringify({ owner: fixture.context.id }))
          .run();
      }
    }),
  );
  for (const fixture of fixtures) {
    expect(await fixture.storage.KV.get("same")).toBe(fixture.context.id);
    const object = await fixture.storage.BUCKET.get("same");
    assert(object, "each worktree reads back its own object");
    expect(await object.text()).toBe(fixture.context.id);
    if (fixture.postgres) {
      const pool = new Pool({
        connectionString: fixture.postgres.urls.SHARD_0,
      });
      try {
        const result = await pool.query<{ payload: { owner: string } }>(
          "SELECT payload FROM domain_events WHERE id='same'",
        );
        expect(result.rows[0].payload.owner).toBe(fixture.context.id);
      } finally {
        await pool.end();
      }
    } else {
      assert(fixture.d1, "a D1 worktree has a platform proxy");
      const result = await fixture.d1.env.SHARD_0.prepare(
        "SELECT payload FROM domain_events WHERE id='same'",
      ).first<{ payload: string }>();
      assert(result, "each worktree reads back its own event");
      expect(JSON.parse(result.payload)).toEqual({
        owner: fixture.context.id,
      });
    }
  }
});
it("scopes migrations and LISTEN/NOTIFY to the Postgres schema, rejects foreign tables and ignores rollback wakeups", async () => {
  const [a, b] = postgresFixtures();
  const seenA: string[] = [],
    seenB: string[] = [];
  listeners.push(
    await startListener({
      connectionString: a.postgres.urls.SHARD_0,
      databaseId: "shard-0",
      recoverySeconds: 3600,
      deliver: async (message) => {
        seenA.push(message.eventId);
      },
    }),
  );
  listeners.push(
    await startListener({
      connectionString: b.postgres.urls.SHARD_0,
      databaseId: "shard-0",
      recoverySeconds: 3600,
      deliver: async (message) => {
        seenB.push(message.eventId);
      },
    }),
  );
  const pool = new Pool({ connectionString: a.postgres.urls.SHARD_0 });
  try {
    await expect(
      pool.query(`SELECT * FROM "${b.context.schema}".domain_events`),
    ).rejects.toThrow("permission denied");
    const scope = await pool.query<{ scope: string }>(
      "SELECT current_schema() AS scope",
    );
    expect(scope.rows[0].scope).toBe(a.context.schema);
    await migratePostgres(a.postgres.urls.SHARD_0, "tenant", source);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO domain_events(id,tenant_id,type,payload,created_at) VALUES ('rolled-back','same','native.requested','{}',1)",
      );
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    await pool.query(
      "INSERT INTO domain_events(id,tenant_id,type,payload,created_at) VALUES ('only-a','same','native.requested','{}',1)",
    );
    const deadline = Date.now() + 5000;
    while (!seenA.includes("only-a")) {
      if (Date.now() > deadline)
        throw new Error("Schema-specific notification was missed");
      await new Promise((done) => setTimeout(done, 20));
    }
    expect(seenA).not.toContain("rolled-back");
    expect(seenB).not.toContain("only-a");
  } finally {
    await pool.end();
  }
});
it("uses the same managed connection URLs in native configuration and refuses disabled native execution", async () => {
  for (const binding of ["CONTROL_DB", "SHARD_0", "SHARD_1"])
    for (const name of [
      `POSTGRES_${binding}_URL`,
      `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`,
    ])
      if (!originalEnvironment.has(name))
        originalEnvironment.set(name, process.env[name]);
  for (const fixture of fixtures) {
    if (!fixture.temporal) {
      await expect(nativeConfiguration(fixture.root, "local")).rejects.toThrow(
        "disabled",
      );
      continue;
    }
    const config = await nativeConfiguration(fixture.root, "local");
    expect(config.prefix).toBe(fixture.context.prefix);
    expect(config.dispatcherPort).toBe(fixture.context.ports.dispatcher);
    if (fixture.postgres) {
      await configureLocalPostgres(fixture.root);
      expect(process.env.POSTGRES_SHARD_0_URL).toBe(
        fixture.postgres.urls.SHARD_0,
      );
    }
  }
});
it("routes identical job IDs to each worktree's rendering and agent-runtime workers on one Temporal namespace", async () => {
  const active = fixtures.filter((fixture) => fixture.temporal),
    workers: Worker[] = [],
    runs: Promise<void>[] = [];
  try {
    for (const fixture of active) {
      const config = await nativeConfiguration(fixture.root, "local");
      for (const target of ["rendering", "agent-runtime"] as const) {
        const worker = await Worker.create({
          connection: temporal.nativeConnection,
          namespace: config.namespace,
          taskQueue: taskQueue(config, target),
          workflowsPath: fileURLToPath(
            new URL("./workflows.ts", import.meta.url),
          ),
          activities: {
            smokeNative: async () => ({ owner: fixture.context.id, target }),
          },
        });
        workers.push(worker);
        runs.push(worker.run());
      }
    }
    const results = await Promise.all(
      active.flatMap((fixture) =>
        (["rendering", "agent-runtime"] as const).map(async (target) => {
          const config = await nativeConfiguration(fixture.root, "local");
          const result = await temporal.client.workflow.execute(
            "nativeSmokeWorkflow",
            {
              workflowId: temporalWorkflowId(config, "same", `same-${target}`),
              taskQueue: taskQueue(config, target),
            },
          );
          expect(result).toEqual({ owner: fixture.context.id, target });
          return result;
        }),
      ),
    );
    expect(results).toHaveLength(4);
  } finally {
    for (const worker of workers) worker.shutdown();
    await Promise.allSettled(runs);
  }
});
it.skipIf(selection.provider !== "postgres")(
  "captures native database URLs per worker instead of leaking process-global connection state",
  async () => {
    const pair = postgresFixtures();
    const results = await Promise.all(
      pair.map((fixture) =>
        withNativeDatabase(
          async (env) => {
            const row = await env.SHARD_0.prepare(
              "SELECT current_schema() AS scope",
            ).first<{ scope: string }>();
            assert(row, "current_schema() returns a row");
            return row.scope;
          },
          { postgresUrls: fixture.postgres.urls },
        ),
      ),
    );
    expect(results).toEqual(pair.map((fixture) => fixture.context.schema));
  },
);

it("removes one worktree's schemas, cache, objects and running executions while preserving another", async () => {
  await Promise.all(listeners.splice(0).map((listener) => listener.close()));
  const [a, b] = postgresFixtures(),
    native = b;
  const config = await nativeConfiguration(native.root, "local");
  await writeFile(
    join(native.root, "state/temporal-used.json"),
    JSON.stringify({
      prefix: config.prefix,
      address: config.address,
      namespace: config.namespace,
    }),
  );
  const owned = await temporal.client.workflow.start("nativeSmokeWorkflow", {
    workflowId: temporalWorkflowId(config, "same", "pending"),
    taskQueue: taskQueue(config, "rendering"),
  });
  const foreign = await temporal.client.workflow.start("nativeSmokeWorkflow", {
    workflowId: "foreign:pending",
    taskQueue: "foreign-rendering",
  });
  await cancelWorktreeExecutions(native.root);
  expect((await owned.describe()).status.name).toBe("TERMINATED");
  expect((await foreign.describe()).status.name).toBe("RUNNING");
  await foreign.terminate("test cleanup");
  await clearWorktreeStorage(b.root);
  await removeWorktreePostgres(b.root);
  expect(await readWorktreePostgres(b.root)).toBeUndefined();
  expect(await a.storage.KV.get("same")).toBe(a.context.id);
  const kept = await a.storage.BUCKET.get("same");
  assert(kept, "the other worktree keeps its object");
  expect(await kept.text()).toBe(a.context.id);
  const pool = new Pool({ connectionString: a.postgres.urls.SHARD_0 });
  try {
    expect(
      (await pool.query("SELECT 1 FROM domain_events WHERE id='same'"))
        .rowCount,
    ).toBe(1);
  } finally {
    await pool.end();
  }
});

it("reuses the same credentials under concurrent setup and restarts the shared Postgres server without data loss", async () => {
  const fixture = plainPostgresFixture();
  const [one, two] = await Promise.all([
    ensureWorktreePostgres(fixture.root),
    ensureWorktreePostgres(fixture.root),
  ]);
  expect(one.urls).toEqual(two.urls);
  await stopSharedInfrastructure(root);
  const restarted = await ensureWorktreePostgres(fixture.root);
  const pool = new Pool({ connectionString: restarted.urls.SHARD_0 });
  try {
    expect(
      (await pool.query("SELECT 1 FROM domain_events WHERE id='same'"))
        .rowCount,
    ).toBe(1);
  } finally {
    await pool.end();
  }
});

it("recovers interrupted setup when the worktree ownership manifest has not been written", async () => {
  const fixture = plainPostgresFixture();
  const file = join(fixture.root, "state/worktree-postgres.json"),
    before = await readFile(file, "utf8");
  await rm(file);
  try {
    const resumed = await ensureWorktreePostgres(fixture.root);
    const pool = new Pool({ connectionString: resumed.urls.SHARD_0 });
    try {
      expect(
        (await pool.query("SELECT 1 FROM domain_events WHERE id='same'"))
          .rowCount,
      ).toBe(1);
    } finally {
      await pool.end();
    }
  } finally {
    await writeFile(file, before, { mode: 0o600 });
  }
});
it("recovers the shared service descriptor from its owned container after an interrupted write", async () => {
  const fixture = plainPostgresFixture();
  const file = join(root, "state/shared/postgres.json"),
    before = await readFile(file, "utf8");
  await rm(file);
  try {
    const resumed = await ensureWorktreePostgres(fixture.root);
    const pool = new Pool({ connectionString: resumed.urls.SHARD_0 });
    try {
      expect(
        (await pool.query("SELECT 1 FROM domain_events WHERE id='same'"))
          .rowCount,
      ).toBe(1);
    } finally {
      await pool.end();
    }
  } finally {
    await writeFile(file, before, { mode: 0o600 });
  }
});
