import type { PluginFile } from "@tx-agent-kit/application/control-plane/worker";
import { type AnyWorkflow, isWorkflow } from "./sdk-pending";

/** The workflows that the factories of these plugins name, each once. */
export const workflowsOf = (files: ReadonlyArray<PluginFile>): ReadonlyArray<AnyWorkflow> => {
  const found = new Set<AnyWorkflow>();
  for (const { exported } of files) {
    if (exported === undefined || !("factories" in exported) || !Array.isArray(exported.factories)) continue;
    // Whatever else is wrong with a factory is for the control plane to say.
    const factories: ReadonlyArray<object | null> = exported.factories;
    for (const factory of factories) {
      if (factory !== null && typeof factory === "object" && "workflow" in factory && isWorkflow(factory.workflow)) found.add(factory.workflow);
    }
  }
  return [...found];
};
