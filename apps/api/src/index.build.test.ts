import { project } from "../../../project.config.ts";
import selection from "../../../database.config.json";
import { testPostgres } from "../../../scripts/test-postgres";
const postgres = selection.provider === "postgres" ? await testPostgres() : undefined;
import { makeEdgeClient } from "@tx-agent-kit/application/api";
import { Effect, Schema } from "effect";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after,before,test } from "node:test";
import { promisify } from "node:util";
import { createTestHarness } from "wrangler";

// This suite deliberately runs production bundles from Node, independently
// of the in-workerd Vitest suite. Harness storage is isolated, never state/v3.
const root = process.cwd();
const D1_BINDINGS = ["CONTROL_DB", "SHARD_0", "SHARD_1"] as const;
const output = await mkdtemp(join(tmpdir(), "edge-worker-build-"));
const server = createTestHarness({
  root,
  workers: ["api", "worker", "mcp"].map((app) => ({
    configPath: `apps/${app}/wrangler.jsonc`,
    prebuiltWorkerDir: join(output, app),
    vars: { LOCAL_EXTERNAL_EFFECTS: "false", ENABLED_MODULES: "" },
    secrets: {
      AUTH_SECRET: "build-test-secret-at-least-32-characters-long",
      STRIPE_SECRET_KEY: "",
      RESEND_API_KEY: "",
    },
  })),
});

before(
  async () => {
    for (const app of ["api", "worker", "mcp"]) {
      // execFile rejects on a failed build, before any runtime can load output.
      await promisify(execFile)(
        "pnpm",
        [
          "exec",
          "wrangler",
          "deploy",
          "--dry-run",
          "--config",
          `apps/${app}/wrangler.jsonc`,
          "--outdir",
          join(output, app),
        ],
        { cwd: root, maxBuffer: 8 * 1024 * 1024 },
      );
    }
    await server.listen();
    if (selection.provider === "d1") {
      // PlatformEnv types these bindings by the selected provider (Hyperdrive under
      // Postgres), so the D1 branch names the env it migrates.
      const api = server.getWorker<Record<(typeof D1_BINDINGS)[number], D1Database>>();
      for (const binding of D1_BINDINGS) await api.applyD1Migrations(binding);
    }
  },
  { timeout: 120_000 },
);

after(async () => {
  try {
    await server.close();
  } finally {
    await rm(output, { recursive: true, force: true });
    await postgres?.dispose();
  }
});

test("bundled API authenticates signup and serves generated SDK operations with the selected database", async () => {
  const { url } = await server.listen();
  const response = await server.fetch("/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3310",
    },
    body: JSON.stringify({
      name: "Build fixture",
      email: `${crypto.randomUUID()}@example.test`,
      password: "build-fixture-password-123",
    }),
  });
  assert.equal(response.status, 200);
  const login = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(await response.json());
  assert.ok(login.token);
  const client = await Effect.runPromise(
    makeEdgeClient(url.origin, {
      headers: { authorization: `Bearer ${login.token}` },
    }),
  );
  const created = await Effect.runPromise(
    client.organizations.createOrganization({
      payload: { name: "Bundled organization", slug: crypto.randomUUID() },
    }),
  );
  assert.ok(created.id);
  const listed = await Effect.runPromise(
    client.organizations.listOrganizations(),
  );
  assert.equal(
    listed.find((org) => org.id === created.id)?.role,
    "owner",
  );
  const healthResponse = await server.fetch("/health");
  assert.equal(healthResponse.status, 200);
  const healthBody = Schema.decodeUnknownSync(
    Schema.Struct({ status: Schema.String, commit: Schema.String, provider: Schema.String }),
  )(await healthResponse.json());
  assert.equal(healthBody.status, "ok");
  assert.equal(healthBody.commit, "dev");
  assert.equal(healthBody.provider, selection.provider);
  assert.equal((await server.fetch("/api/organizations")).status, 401);
});

test("bundled service bindings route MCP, jobs and public assets", async () => {
  assert.equal((await server.fetch("/mcp")).status, 401);
  const jobs = await server.getWorker(`${project.slug}-worker`).fetch("/");
  assert.deepEqual(await jobs.json(), { service: "jobs", ok: true });
  const sitemap = await server.fetch("/sitemap.xml");
  assert.equal(sitemap.status, 200);
  assert.match(await sitemap.text(), /<urlset/);
  const journal = await server.fetch("/journal?from=legacy", {
    redirect: "manual",
  });
  assert.equal(journal.status, 308);
  const location = journal.headers.get("location");
  assert.ok(location);
  assert.equal(new URL(location).pathname, "/blog");
});
