import { importPluginFiles, type PluginFile } from "@tx-agent-kit/application/control-plane/worker";
import { type AnyWorkflow, isWorkflow } from "@tx-agent-kit/sdk";
import { Effect } from "effect";

/** The workflows that the factories of these plugins name, each once. */
const workflowsOf = (files: ReadonlyArray<PluginFile>): ReadonlyArray<AnyWorkflow> => {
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

export interface LoadedWorkflows {
  readonly workflows: ReadonlyArray<AnyWorkflow>;
  /** What could not be imported, and why: a sentence for each file. */
  readonly problems: ReadonlyArray<string>;
}

/** The workflows of the plugin files the control plane loads too: `<folder>/<name>/index.ts` or `index.mjs`. */
export const loadWorkflows = (verticalsDir: string): Effect.Effect<LoadedWorkflows> =>
  importPluginFiles(verticalsDir).pipe(
    Effect.map((files) => ({ workflows: workflowsOf(files), problems: files.flatMap(({ problem }) => problem ?? []) })),
  );
