import { project } from "../../../project.config";
import { assert, expect, it } from "vitest";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { fileURLToPath } from "node:url";
import {
  Credits,
  inTenantDatabase,
  nativeJob,
  placeTenant,
} from "@tx-agent-kit/application";
import { nativeEventId, openDatabaseBindings, run } from "@tx-agent-kit/runtime";
import { Effect } from "effect";
import selection from "../../../database.config.json";
import { testPostgres } from "../../../scripts/test-postgres";
import { activities } from "./activities";
import { dispatchNative } from "./dispatch";
import { closeNativeDatabasePools, loadDispatch } from "./data";
import type { NativeConfig } from "./config";
it.skipIf(selection.provider !== "postgres")(
  "executes the real native activities against shared Postgres services",
  async () => {
    const postgres = await testPostgres();
    const previous = new Map<string, string | undefined>();
    for (const [binding, url] of Object.entries(postgres.urls)) {
      const key = `POSTGRES_${binding}_URL`;
      previous.set(key, process.env[key]);
      process.env[key] = url;
    }
    const { CONTROL_DB, SHARD_0, SHARD_1 } = postgres.urls;
    assert(CONTROL_DB && SHARD_0 && SHARD_1, "testPostgres creates every binding");
    const database = openDatabaseBindings({ CONTROL_DB, SHARD_0, SHARD_1 });
    let temporal: TestWorkflowEnvironment | undefined;
    try {
      const tenantId = "native-activity-tenant",
        jobId = "native-activity-job";
      await run(placeTenant(database.env, tenantId, "shard-0"));
      await run(
        inTenantDatabase(
          database.env,
          database.env.SHARD_0,
          tenantId,
          Credits.use((s) =>
            Effect.gen(function* () {
              yield* s.grant("fixture", 10);
              yield* s.reserveInternal(jobId, 2, "native:rendering:smoke", 120000);
            }),
          ),
          Credits.Live,
        ),
      );
      await run(
        nativeJob(database.env, tenantId, (s) =>
          s.request({
            id: jobId,
            target: "rendering",
            kind: "smoke",
            input: {},
            credits: 2,
            deadlineAt: Date.now() + 60000,
          }),
        ),
      );
      await run(nativeJob(database.env, tenantId, (s) => s.ready(jobId)));
      const environment = await TestWorkflowEnvironment.createTimeSkipping();
      temporal = environment;
      const config: NativeConfig = {
        environment: "local",
        project: project.slug,
        prefix: "native-activity",
        database: "postgres",
        address: "unused:7233",
        namespace: environment.client.options.namespace,
        tls: false,
        auth: "none",
        dispatcherUrl: "http://127.0.0.1:1",
        apiUrl: "http://127.0.0.1:1",
        queuePrefix: "native-activity",
        recoverySeconds: 60,
        connection: {
          address: "unused:7233",
        },
      };
      const message = {
        tenantId,
        databaseId: "shard-0",
        eventId: nativeEventId("requested", tenantId, jobId),
      };
      const worker = await Worker.create({
        connection: environment.nativeConnection,
        taskQueue: "native-activity-rendering",
        workflowsPath: fileURLToPath(
          new URL("./workflows.ts", import.meta.url),
        ),
        activities: activities(config, "rendering"),
      });
      await worker.runUntil(async () => {
        await dispatchNative(
          environment.client,
          config,
          message,
          await loadDispatch(config, message),
        );
        const result = await environment.client.workflow
          .getHandle(`native-activity:native:${tenantId}:${jobId}`)
          .result();
        expect(result).toEqual({ ok: true, target: "rendering" });
      });
      const job = await run(
        nativeJob(database.env, tenantId, (s) => s.get(jobId)),
      );
      expect(job.status).toBe("succeeded");
      expect(job.result).toEqual({ ok: true, target: "rendering" });
    } finally {
      await temporal?.teardown();
      await closeNativeDatabasePools();
      await database.dispose();
      await postgres.dispose();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
);
