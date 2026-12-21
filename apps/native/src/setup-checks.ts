import { assertLocalEndpoint } from "@tx-agent-kit/runtime";
import { recordWorktreeExecution } from "./worktree-executions";
import {
  readWorktreeContext,
  publicWorktreeContext,
} from "../../../scripts/worktree/context";
import {
  readSharedStorage,
  sharedStorageHealthy,
} from "../../../scripts/worktree/storage";
import { readWorktreePostgres } from "../../../scripts/worktree/postgres";
import {
  readObservability,
  validateObservability,
} from "../../../scripts/setup-observability";
import { readDatabaseSelection } from "../../../scripts/scaffold-database-lib";
import {
  readExecution,
  validateNative,
  setupChecklist,
  type Environment,
} from "../../../scripts/setup-lib";
import { nativeConfiguration, taskQueue } from "./config";
import { Connection, Client } from "@temporalio/client";
import { Pool } from "pg";
import { directUrl } from "./data";
import { randomUUID } from "node:crypto";
export async function doctor(
  root: string,
  environment: Environment,
  connect: boolean,
) {
  const database = await readDatabaseSelection(root),
    execution = await readExecution(root);
  const errors: string[] = [];
  const observability = (await readObservability(root)).environments[
    environment
  ];
  if (!observability)
    errors.push(`Observability choice is undecided for ${environment}`);
  else
    errors.push(
      ...validateObservability(
        observability.mode,
        environment,
        observability.endpoint,
      ),
    );
  if (
    connect &&
    observability?.mode === "gcp" &&
    (!process.env.OTEL_ACCESS_CLIENT_ID ||
      !process.env.OTEL_ACCESS_CLIENT_SECRET)
  )
    errors.push(
      "Inject OTEL_ACCESS_CLIENT_ID and OTEL_ACCESS_CLIENT_SECRET; run the explicit GCP canary to verify ingestion",
    );
  let connectivityChecked = false;
  const local =
    environment === "local" ? await readWorktreeContext(root) : undefined;
  if (connect && environment === "local") {
    if (!local)
      errors.push(
        "Run pnpm infra:ensure to initialise this worktree's resources",
      );
    const storage = await readSharedStorage(root);
    if (!storage || !(await sharedStorageHealthy(storage)))
      errors.push("Shared KV/R2 storage is unavailable; run pnpm infra:ensure");
    if (database.provider === "postgres") {
      try {
        const postgres = await readWorktreePostgres(root);
        if (!postgres)
          errors.push(
            "Run pnpm infra:ensure to create the worktree Postgres schemas",
          );
        else
          for (const url of Object.values(postgres.urls)) {
            const pool = new Pool({
              connectionString: url,
              max: 1,
              connectionTimeoutMillis: 2000,
            });
            try {
              const scope = await pool.query<{ schema: string }>(
                "SELECT current_schema() AS schema",
              );
              if (scope.rows[0]?.schema !== local?.schema)
                errors.push("Postgres schema does not match this worktree");
            } finally {
              await pool.end();
            }
          }
      } catch {
        errors.push(
          "Local Postgres ownership or connectivity failed; no resources were changed",
        );
      }
    }
    connectivityChecked = true;
  }
  if (!database.decision) errors.push("Database choice is undecided");
  if (execution.temporal === null) errors.push("Temporal choice is undecided");
  const settings = execution.environments[environment];
  if (execution.temporal === true) {
    if (!settings) errors.push(`Missing ${environment} native configuration`);
    else errors.push(...validateNative(settings, environment));
  }
  if (connect && !errors.length && execution.temporal === true) {
    connectivityChecked = true;
    try {
      const config = await nativeConfiguration(root, environment);
      const connection = await Connection.connect(config.connection);
      try {
        await connection.workflowService.describeNamespace({
          namespace: config.namespace,
        });
      } finally {
        await connection.close();
      }
      const secret = process.env.NATIVE_BRIDGE_SECRET;
      if (!secret || secret.length < 32)
        errors.push("Inject NATIVE_BRIDGE_SECRET of at least 32 characters");
      else {
        if (config.worktreeId)
          await assertLocalEndpoint(config.apiUrl, config.worktreeId);
        const api = await fetch(
          new URL("/api/internal/native/health", config.apiUrl),
          {
            headers: { authorization: `Bearer ${secret}` },
            signal: AbortSignal.timeout(10000),
          },
        );
        if (!api.ok)
          errors.push(`API native bridge is unavailable (${api.status})`);
      }
      if (config.database === "d1") {
        const gateway = await fetch(new URL("/health", config.dispatcherUrl), {
          signal: AbortSignal.timeout(10000),
        });
        if (!gateway.ok)
          errors.push(`Native dispatcher is unavailable (${gateway.status})`);
      }
      if (config.database === "postgres")
        for (const binding of ["CONTROL_DB", "SHARD_0", "SHARD_1"]) {
          const pool = new Pool({
            connectionString:
              config.postgresUrls?.[binding] ?? directUrl(binding),
            connectionTimeoutMillis: 10000,
          });
          try {
            await pool.query("SELECT 1");
            if (binding !== "CONTROL_DB") {
              const trigger = await pool.query(
                "SELECT 1 FROM pg_trigger WHERE tgname='tx_outbox_insert_notify' AND NOT tgisinternal",
              );
              if (!trigger.rowCount)
                errors.push(`Apply outbox NOTIFY migration on ${binding}`);
            }
          } finally {
            await pool.end();
          }
        }
    } catch {
      errors.push(
        "Connectivity failed. Check injected credentials, TLS, namespace, direct database URLs and migrations. No secrets were logged.",
      );
    }
  }
  return {
    ok: errors.length === 0,
    environment,
    connectivityChecked,
    resources: local ? publicWorktreeContext(local) : null,
    errors,
    steps: setupChecklist(database.provider, execution.temporal === true),
  };
}
export async function smoke(
  root: string,
  environment: Environment,
  target: string | undefined,
  tenantId?: string,
) {
  if (target !== "rendering" && target !== "agent-runtime")
    return { ok: false, errors: ["Choose --target rendering|agent-runtime"] };
  const config = await nativeConfiguration(root, environment);
  if (tenantId) {
    const token = process.env.NATIVE_SMOKE_TOKEN;
    if (!token)
      return {
        ok: false,
        errors: [
          "Inject NATIVE_SMOKE_TOKEN for an existing tenant administrator (never pass it as a flag)",
        ],
      };
    const id = randomUUID();
    const response = await fetch(
      new URL(
        `/api/organizations/${encodeURIComponent(tenantId)}/native-jobs`,
        config.apiUrl,
      ),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          id,
          target,
          kind: "smoke",
          input: {},
          credits: 1,
          deadlineAt: Date.now() + 120000,
        }),
      },
    );
    if (!response.ok)
      return {
        ok: false,
        errors: [`End-to-end request failed (${response.status})`],
      };
    return {
      ok: true,
      submitted: true,
      jobId: id,
      target,
      next: `pnpm cli native status --tenantId ${tenantId} --id ${id}`,
    };
  }
  const connection = await Connection.connect(config.connection);
  try {
    const client = new Client({ connection, namespace: config.namespace });
    const workflowId = `${config.prefix}:smoke:${randomUUID()}`;
    await recordWorktreeExecution(config, workflowId, target);
    const result = await client.workflow.execute("nativeSmokeWorkflow", {
      workflowId,
      taskQueue: taskQueue(config, target),
      args: [],
      workflowExecutionTimeout: "30 seconds",
    });
    return { ok: true, target, result };
  } finally {
    await connection.close();
  }
}
