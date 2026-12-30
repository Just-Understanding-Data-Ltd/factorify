/** A vertical: the factories a deployment adds, each with its workflow, rubric and arms in one place. */
import { type Agent, agentToolNames, type BoundAgentTools } from "./agent";
import { type AnyFactory, complete, type FactorySupervisor, type OutputType } from "./factory";
import { type FactorifyVerticalPlugin, inWords, sharedId, type VerticalFactorySpec } from "./factory-settings";
import type { AgentSchema } from "./settings";
import type { Tool } from "./tool";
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
      /** For workers only: the tools of the supervisor's own agent (legacy). */
      readonly supervisorTools?: ReadonlyArray<Tool>;
      /** For workers only: the `effect/ai` toolkit of the supervisor's own agent. */
      readonly supervisorBoundTools?: ReadonlyArray<BoundAgentTools>;
    }
  >;
}

/** What to say of the factories that have the id of another one in their vertical. */
const sharing = new WeakMap<AnyFactory, string>();
export const whatItShares = (factory: AnyFactory): string | undefined => sharing.get(factory);

/** By its arms too: without a name of its own it is called what the other one is. */
const called = ({ name, arms }: AnyFactory): string => `"${name}" (arms: ${arms.map(({ slug }) => slug).join(", ") || "none"})`;

/** An agent as data: its tools are code, so only their names. */
const listedAgent = (agent: Agent) => {
  const { tools: _legacy, boundTools: _bound, ...rest } = agent;
  const names = agentToolNames(agent);
  return { ...rest, ...(names.length > 0 ? { tools: names } : {}) };
};

const supervised = ({ agent, ...settings }: FactorySupervisor) => ({
  supervisor: { ...settings, agent: listedAgent(agent) },
  ...(agent.tools && agent.tools.length > 0 ? { supervisorTools: agent.tools } : {}),
  ...(agent.boundTools && agent.boundTools.names.length > 0 ? { supervisorBoundTools: [agent.boundTools] } : {}),
});

/** The vertical's default export. */
export const definePlugin = ({ id, name = inWords(id), version = "1.0.0", factories }: PluginDefinition): VerticalPlugin => {
  for (const [place, second] of factories.entries()) {
    const first = factories.slice(0, place).find((factory) => factory.id === second.id && factory !== second);
    if (first) for (const factory of [first, second]) sharing.set(factory, sharedId(second.id, called(first), called(second)));
  }
  const whole = factories.map((factory) => complete(factory));
  const schemasOf = ({ schemas }: AnyWorkflow) => (schemas ? { schemas: schemas() } : {});
  return {
    id,
    name,
    version,
    factories: whole.map(({ rubric, arms: _arms, agents, previousWorkflows, supervisor, ...factory }) => ({
      ...factory,
      ...schemasOf(factory.workflow),
      defaultRubricId: rubric.id,
      agents: agents.map(listedAgent),
      ...(supervisor ? supervised(supervisor) : {}),
      ...(previousWorkflows.length > 0 ? { previousWorkflows } : {}),
    })),
    // A rubric that several factories share is listed once. Two with one id that differ are both listed, so that loading them says so.
    rubrics: [
      ...new Map(
        whole.map(({ rubric: { criteria, passMark, ...rubric } }) => {
          const criteriaJson = JSON.stringify(criteria);
          return [`${rubric.id} ${passMark} ${criteriaJson}`, { ...rubric, passThreshold: passMark, criteriaJson }];
        }),
      ).values(),
    ],
    arms: whole.flatMap((factory) => factory.arms.map(({ config, ...arm }) => ({ ...arm, factoryId: factory.id, configJson: JSON.stringify(config) }))),
  };
};
