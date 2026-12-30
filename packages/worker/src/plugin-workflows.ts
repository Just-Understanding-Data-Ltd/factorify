import { definitionOf, importPluginFiles, type PluginFile } from "@factorify/application/control-plane/worker";
import { type AnyWorkflow, type BoundAgentTools, isWorkflow, type Tool } from "@factorify/sdk";
import { Effect, Option, Schema } from "effect";
import { type SupervisedFactory, verticalCode, withoutHalfChanges } from "./supervision/factory-code";

/** The factories that a vertical exports. Whatever else is wrong with one is for the control plane to say. */
const factoriesOf = (exported: object | undefined): ReadonlyArray<object> => {
  if (exported === undefined || !("factories" in exported) || !Array.isArray(exported.factories)) return [];
  const factories: ReadonlyArray<object | null> = exported.factories;
  return factories.flatMap((factory) => (factory !== null && typeof factory === "object" ? [factory] : []));
};

/** The workflows that these factories name, earlier versions included, each once. */
const workflowsOf = (factories: ReadonlyArray<object>): ReadonlyArray<AnyWorkflow> => {
  const found = new Set<AnyWorkflow>();
  for (const factory of factories) {
    if ("workflow" in factory && isWorkflow(factory.workflow)) found.add(factory.workflow);
    if (!("previousWorkflows" in factory) || !Array.isArray(factory.previousWorkflows)) continue;
    const previous: ReadonlyArray<object | null> = factory.previousWorkflows;
    for (const earlier of previous) if (isWorkflow(earlier)) found.add(earlier);
  }
  return [...found];
};

/** The tools that each supervised factory lends the agent that looks after it. */
const toolsIn = (factories: ReadonlyArray<object>) => (factoryId: string): ReadonlyArray<Tool> => {
  const factory = factories.find((each) => "id" in each && each.id === factoryId);
  if (factory === undefined || !("supervisorTools" in factory) || !Array.isArray(factory.supervisorTools)) return [];
  const tools: ReadonlyArray<Tool> = factory.supervisorTools;
  return tools;
};

/** The `effect/ai` toolkit that each supervised factory lends the agent that looks after it. */
const boundToolsIn = (factories: ReadonlyArray<object>) => (factoryId: string): BoundAgentTools | undefined => {
  const factory = factories.find((each) => "id" in each && each.id === factoryId);
  if (factory === undefined || !("supervisorBoundTools" in factory) || !Array.isArray(factory.supervisorBoundTools)) return undefined;
  const list: ReadonlyArray<BoundAgentTools> = factory.supervisorBoundTools;
  return list[0];
};

const partsOf = (exported: object | undefined) => {
  const factories = factoriesOf(exported);
  return { workflows: workflowsOf(factories), toolsOf: toolsIn(factories), boundToolsOf: boundToolsIn(factories) };
};

const Supervised = Schema.fromJsonString(Schema.Struct({ factories: Schema.Array(Schema.Struct({ id: Schema.String, supervisor: Schema.optionalKey(Schema.JsonObject) })) }));
const decodeSupervised = Schema.decodeOption(Supervised);

/** The factories of a vertical that an agent looks after. */
const supervisedIn = (file: PluginFile): Effect.Effect<ReadonlyArray<SupervisedFactory>> =>
  Effect.gen(function* () {
    const { factories } = Option.getOrElse(decodeSupervised(definitionOf(file.exported)), () => ({ factories: [] }));
    const supervised = factories.filter(({ supervisor }) => supervisor !== undefined);
    if (supervised.length === 0) return [];
    const { toolsOf, boundToolsOf, ...code } = yield* verticalCode(file, partsOf);
    return supervised.map(({ id }) => ({ id, ...code, tools: () => toolsOf(id), boundTools: () => boundToolsOf(id) }));
  });

export interface LoadedWorkflows {
  readonly workflows: ReadonlyArray<AnyWorkflow>;
  /** The factories among them that an agent looks after. */
  readonly supervised: ReadonlyArray<SupervisedFactory>;
  /** What could not be imported, and why: a sentence for each file. */
  readonly problems: ReadonlyArray<string>;
}

/**
 * The workflows of the plugin files the control plane loads too: `<folder>/<name>/index.ts` or `index.mjs`. What a
 * supervisor left half changed is put back where its vertical does not load without that, unless this `onlyLooks`.
 */
export const loadWorkflows = (verticalsDir: string, { onlyLooks = false } = {}): Effect.Effect<LoadedWorkflows> =>
  Effect.gen(function* () {
    const found = yield* importPluginFiles(verticalsDir);
    const { files, problems } = onlyLooks ? { files: found, problems: [] } : yield* withoutHalfChanges(found);
    return {
      workflows: workflowsOf(files.flatMap(({ exported }) => factoriesOf(exported))),
      supervised: (yield* Effect.forEach(files, supervisedIn)).flat(),
      problems: [...problems, ...files.flatMap(({ problem }) => problem ?? [])],
    };
  });
