import { Client, Connection } from "@temporalio/client";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { OwnedExecutionSchema } from "./worktree-executions";
import { nativeConfiguration } from "./config";
import { readExecution } from "../../../scripts/setup-lib";
import { readWorktreeContext } from "../../../scripts/worktree/context";
/** state/temporal-used.json and each state/temporal-executions record, as recordWorktreeExecution writes them. */
const TemporalMarker = Schema.fromJsonString(
  Schema.Struct({
    prefix: Schema.String,
    address: Schema.String,
    namespace: Schema.String,
  }),
);
const OwnedExecutionRecord = Schema.fromJsonString(OwnedExecutionSchema);
/** Exact IDs and task queues are checked before cancellation. Shared namespace history is retained. */
export async function cancelWorktreeExecutions(root: string) {
  const context = await readWorktreeContext(root);
  const marker = await readFile(
    join(root, "state/temporal-used.json"),
    "utf8",
  ).catch((error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  });
  if (!context || !marker) return;
  const recorded = Schema.decodeUnknownSync(TemporalMarker)(marker);
  if (recorded.prefix !== context.prefix)
    throw new Error("Temporal cleanup ownership mismatch");
  const execution = await readExecution(root),
    settings = execution.environments.local;
  if (
    !settings ||
    settings.address !== recorded.address ||
    settings.namespace !== recorded.namespace
  )
    throw new Error(
      "Restore the recorded local Temporal endpoint before removing its worktree",
    );
  const config = await nativeConfiguration(root, "local", true);
  const connection = await Connection.connect(config.connection);
  try {
    const client = new Client({ connection, namespace: config.namespace });
    await client.connection.withDeadline(Date.now() + 30000, async () => {
      const known = new Map<string, string | undefined>();
      for (const name of await readdir(
        join(root, "state/temporal-executions"),
      ).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
          return [];
        throw error;
      })) {
        if (!/^[a-f0-9]{64}\.json$/.test(name))
          throw new Error("Invalid execution ownership record");
        const record = Schema.decodeUnknownSync(OwnedExecutionRecord)(
          await readFile(join(root, "state/temporal-executions", name), "utf8"),
        );
        if (
          record.prefix !== context.prefix ||
          !record.workflowId.startsWith(context.prefix + ":") ||
          record.address !== config.address ||
          record.namespace !== config.namespace
        )
          throw new Error("Temporal execution ownership mismatch");
        known.set(record.workflowId, undefined);
      }
      // Supplement the durable exact-ID records with retained visibility history.
      const lower = `${context.prefix}:`,
        upper = `${context.prefix};`;
      for await (const workflow of client.workflow.list({
        query: `ExecutionStatus = 'Running' AND WorkflowId >= '${lower}' AND WorkflowId < '${upper}'`,
      })) {
        if (!workflow.workflowId.startsWith(lower))
          throw new Error("Temporal prefix query returned a foreign execution");
        known.set(workflow.workflowId, workflow.runId);
      }
      for (const [workflowId, runId] of known) {
        const handle = client.workflow.getHandle(workflowId, runId);
        let description;
        try {
          description = await handle.describe();
        } catch (error) {
          if (error instanceof Error && error.name === "WorkflowNotFoundError")
            continue;
          throw error;
        }
        if (
          ![
            `${context.prefix}-rendering`,
            `${context.prefix}-agent-runtime`,
          ].includes(description.taskQueue)
        )
          throw new Error("Temporal execution has a foreign task queue");
        if (description.status.name !== "RUNNING") continue;
        // Removal discards local state. Terminate exact owned IDs even when their worker is stopped.
        await handle.terminate("Owned local worktree removed");
        const closed = await handle.describe();
        if (closed.status.name === "RUNNING")
          throw new Error(
            "Temporal execution is still running; worktree retained",
          );
      }
    });
  } finally {
    await connection.close();
  }
}
