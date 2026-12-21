import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { atomicJson } from "../../../scripts/worktree/context";
import type { NativeConfig } from "./config";
import { NativeJobTargetSchema } from "@tx-agent-kit/application/api";
import { Schema } from "effect";
export const OwnedExecutionSchema = Schema.Struct({
  workflowId: Schema.String,
  prefix: Schema.String,
  target: NativeJobTargetSchema,
  address: Schema.String,
  namespace: Schema.String,
});
export type OwnedExecution = typeof OwnedExecutionSchema.Type;
/** Record before starting: cleanup must not depend on eventually consistent Temporal visibility. */
export type ExecutionOwner = Pick<
  NativeConfig,
  "environment" | "worktreeRoot" | "prefix" | "address" | "namespace"
>;
export async function recordWorktreeExecution(
  config: ExecutionOwner,
  workflowId: string,
  target: OwnedExecution["target"],
) {
  if (config.environment !== "local" || !config.worktreeRoot) return;
  if (!workflowId.startsWith(config.prefix + ":"))
    throw new Error("Refusing an unscoped local Temporal execution");
  const directory = join(config.worktreeRoot, "state/temporal-executions");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await atomicJson(
    join(
      directory,
      createHash("sha256").update(workflowId).digest("hex") + ".json",
    ),
    {
      workflowId,
      prefix: config.prefix,
      target,
      address: config.address,
      namespace: config.namespace,
    },
  );
  await atomicJson(join(config.worktreeRoot, "state/temporal-used.json"), {
    prefix: config.prefix,
    address: config.address,
    namespace: config.namespace,
  });
}
