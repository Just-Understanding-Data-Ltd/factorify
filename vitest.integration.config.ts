import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import {
  createIsolatedTestSchema,
  type IsolatedTestSchema,
} from "@tx-agent-kit/testing/postgres";
import selection from "./database.config.json";
import {
  connectionVariable,
  postgresBindings,
} from "./scripts/postgres-connections";
import { migratePostgres } from "./scripts/postgres-migrations";
import { testPostgres } from "./scripts/test-postgres";

interface IntegrationPostgresHandle {
  readonly urls: Record<string, string>;
  readonly dispose: () => Promise<void>;
}

async function provisionIntegrationPostgres(): Promise<
  IntegrationPostgresHandle | undefined
> {
  if (selection.provider !== "postgres") return undefined;

  const adminUrl =
    process.env.TEST_POSTGRES_ADMIN_URL?.trim() ||
    process.env.TEST_POSTGRES_URL?.trim();

  if (adminUrl) {
    const schemas: IsolatedTestSchema[] = [];
    const urls: Record<string, string> = {};
    const dispose = async () => {
      await Promise.allSettled(schemas.map((schema) => schema.drop()));
    };
    try {
      for (const binding of postgresBindings) {
        const isolated = await createIsolatedTestSchema(
          adminUrl,
          binding.toLowerCase(),
        );
        schemas.push(isolated);
        urls[binding] = isolated.databaseUrl;
        process.env[connectionVariable(binding)] = isolated.databaseUrl;
        await migratePostgres(
          isolated.databaseUrl,
          binding === "CONTROL_DB" ? "control" : "tenant",
        );
      }
      return { urls, dispose };
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  return testPostgres();
}

const postgres = await provisionIntegrationPostgres();
const globalSetupFiles = process.env.VITEST_INTEGRATION_GLOBAL_SETUP
  ? [process.env.VITEST_INTEGRATION_GLOBAL_SETUP]
  : [];

export default defineConfig({
  plugins: [
    ...(postgres
      ? [
          {
            name: "tx-agent-kit-postgres-teardown",
            configureVitest({
              vitest,
            }: {
              vitest: { onClose: (fn: () => Promise<void> | void) => void };
            }) {
              vitest.onClose(async () => {
                await postgres.dispose();
              });
            },
          },
        ]
      : []),
    cloudflareTest({
      wrangler: { configPath: "./apps/worker/wrangler.jsonc" },
      miniflare: {
        ...(postgres ? { hyperdrives: postgres.urls } : {}),
        queueProducers: {
          NATIVE_DISPATCH: { queueName: "test-native-dispatch" },
        },
        bindings: {
          ...(process.env.OBSERVABILITY_TEST === "true" &&
          process.env.OTEL_TEST_URLS !== undefined
            ? { OTEL_TEST_URLS: process.env.OTEL_TEST_URLS }
            : {}),
          TEMPORAL_ENABLED: "true",
          NATIVE_TRANSPORT:
            selection.provider === "postgres" ? "postgres" : "queue",
          AUTH_SECRET: "local-test-secret-at-least-32-characters-long",
          APP_URL: "http://localhost:3310",
          ...(postgres
            ? {}
            : {
                CONTROL_MIGRATIONS: await readD1Migrations({
                  migrationsDir: "./packages/db/migrations/d1/control",
                  migrationsPattern:
                    "packages/db/migrations/d1/control/**/migration.sql",
                }),
                TENANT_MIGRATIONS: await readD1Migrations({
                  migrationsDir: "./packages/db/migrations/d1/tenant",
                  migrationsPattern:
                    "packages/db/migrations/d1/tenant/**/migration.sql",
                }),
              }),
        },
      },
    }),
  ],
  test: {
    name: "worker",
    include: ["{apps,packages}/**/*.integration.test.ts"],
    globalSetup: globalSetupFiles,
    setupFiles: ["./scripts/test-setup.ts"],
    testTimeout: 30_000,
    fileParallelism: false,
    isolate: false,
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["pg"],
          rolldownOptions: {
            external: [
              ...builtinModules,
              ...builtinModules.map((name) => `node:${name}`),
              "cloudflare:sockets",
            ],
          },
        },
      },
    },
  },
});
