/** A vertical: the factories a deployment adds, each with its workflow, rubric and arms in one place. */
import { type AnyFactory, complete, type OutputType } from "./factory";
import { type FactorifyVerticalPlugin, inWords, type VerticalFactorySpec } from "./factory-settings";
import type { AgentSchema } from "./settings";
import type { AnyWorkflow } from "./workflow";

export interface PluginDefinition {
  /** Which factories are this vertical's. Keep it: factories are stored with it. */
  readonly id: string;
  /** What people read. The id in words by default. */
  readonly name?: string;
  readonly version?: string;
  /** Its factories, each made with `defineFactory`. */
  readonly factories: ReadonlyArray<AnyFactory>;
}

/** What `definePlugin` makes: the shape the control plane and the worker load. */
export interface VerticalPlugin extends Omit<FactorifyVerticalPlugin, "factories"> {
  readonly factories: ReadonlyArray<
    Omit<VerticalFactorySpec, "outputType" | "workflow" | "agents"> & {
      readonly outputType: OutputType;
      readonly workflow: AnyWorkflow;
      readonly agents: ReadonlyArray<typeof AgentSchema.Type>;
      /** For workers only: the control plane knows a run's version from the run. */
      readonly previousWorkflows?: ReadonlyArray<AnyWorkflow>;
    }
  >;
}

/** The vertical's default export. */
export const definePlugin = ({ id, name = inWords(id), version = "1.0.0", factories }: PluginDefinition): VerticalPlugin => {
  const whole = factories.map((factory) => complete(factory));
  return {
    id,
    name,
    version,
    factories: whole.map(({ rubric, arms: _arms, agents, previousWorkflows, ...factory }) => ({
      ...factory,
      defaultRubricId: rubric.id,
      agents: agents.map(({ tools, ...agent }) => ({ ...agent, ...(tools ? { tools: tools.map((tool) => tool.name) } : {}) })),
      ...(previousWorkflows.length > 0 ? { previousWorkflows } : {}),
    })),
    // A rubric that several factories share is listed once.
    rubrics: [
      ...new Map(
        whole.map(({ rubric: { criteria, passMark, ...rubric } }) => [rubric.id, { ...rubric, passThreshold: passMark, criteriaJson: JSON.stringify(criteria) }]),
      ).values(),
    ],
    arms: whole.flatMap((factory) => factory.arms.map(({ config, ...arm }) => ({ ...arm, factoryId: factory.id, configJson: JSON.stringify(config) }))),
  };
};
