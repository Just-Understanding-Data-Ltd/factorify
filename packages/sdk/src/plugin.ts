/** A vertical: the factories a deployment adds, each with its workflow, rubric and arms in one place. */
import type { ReasoningLevel } from "@tx-agent-kit/provider-core/model";
import type { Schema } from "effect";
import type { Agent } from "./agent";
import type { Improve, RewardFormula } from "./factory-settings";
import type { RubricCriterion } from "./rubric";
import type { AgentSchema, WrittenSettings } from "./settings";
import type { AnyWorkflow } from "./workflow";

export type OutputType =
  | "video/mp4"
  | "image/png"
  | "image/carousel"
  | "text/markdown"
  | "audio/mpeg"
  | "web/bundle"
  | "application/json";

/** The layout of a factory's annotation screen. */
export interface AnnotationView {
  readonly id: string;
  readonly factoryId: string;
  readonly presetName: string;
  readonly tableColumns: ReadonlyArray<string>;
  readonly defaultFilters: {
    readonly unannotatedOnly: boolean;
    readonly status?: string;
    readonly onlyDisagreements?: boolean;
  };
  readonly viewerPanels: ReadonlyArray<
    "primary-output" | "timeline-ast" | "contact-sheet" | "rubric-ai-evidence" | "agent-thread" | "run-manifest" | "lagged-metrics"
  >;
  readonly verdictActions: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly hotkey: string;
    readonly tone: "positive" | "negative" | "warning" | "neutral";
    readonly workflowDecision: "approved" | "rejected" | "rewind";
    readonly rewindToStage?: string;
  }>;
  readonly visibleCriterionIds: ReadonlyArray<string>;
  readonly quickTags: ReadonlyArray<string>;
  readonly autoPlay: boolean;
  readonly autoAdvance: boolean;
  readonly mobileCompactMode: boolean;
}

/** Only listed agents: without a list, `never`, no name will do. */
type ReplacedAgents<Name extends string> = [Name] extends [never] ? { readonly [name: string]: never } : { readonly [N in Name]?: WrittenSettings };

/** An arm's settings. The workflow reads its own as `run.arm`; the ones named here change its agents. */
export interface ArmConfig<Name extends string = string> {
  /** The provider instance for agents that name none, "claude" by default, and its model and reasoning. */
  readonly provider?: string;
  readonly model?: string;
  readonly reasoning?: ReasoningLevel;
  /** Changes what these agents are set to: `{ writer: { reasoning: "low" } }`. */
  readonly agents?: ReplacedAgents<Name>;
  readonly [setting: string]: Schema.Json | ReplacedAgents<Name>;
}

export interface FactoryDefinition<Name extends string = string> {
  readonly id: string;
  readonly name: string;
  readonly outputType: OutputType;
  readonly workflow: AnyWorkflow;
  /** The workflow's named agents. Arms can change these and no others. */
  readonly agents?: ReadonlyArray<Agent<Name>>;
  /**
   * Versions that runs under way were made with. Workers keep carrying them out; new runs use `workflow`.
   * Remove one when its runs have all ended.
   */
  readonly previousWorkflows?: ReadonlyArray<AnyWorkflow>;
  readonly rubric: {
    /** `<factory id>-rubric` by default. Two factories may give the same rubric. */
    readonly id?: string;
    /** `<factory name> rubric` by default. */
    readonly name?: string;
    readonly version?: string;
    /** The score, 0 to 100, from which work passes. */
    readonly passMark: number;
    readonly criteria: ReadonlyArray<RubricCriterion>;
  };
  /** The settings the bandit chooses between; `run.arm` is the chosen one's `config`. */
  readonly arms: ReadonlyArray<{
    readonly slug: string;
    /** `<factory id>-<slug>` by default. */
    readonly id?: string;
    readonly status?: "active" | "candidate" | "retired";
    readonly config: ArmConfig<NoInfer<Name>>;
  }>;
  readonly version?: string;
  /** Whether reviews wait for a person (the default) or pass by themselves, unless a verdict turned the work down. */
  readonly approvalMode?: "needs_human_approve" | "auto_approve";
  /** The score a review needs to pass by itself under "auto_approve". Without it, a verdict needs the rubric's pass mark, and work without one passes. */
  readonly autoApproveMinScore?: number;
  /** What a finished run earns its arm. By default its score, or everything when nothing scored it. */
  readonly reward?: RewardFormula;
  /** Lets Factorify propose better instructions for these agents, as arms that wait for you to make them active. */
  readonly improve?: Omit<Improve, "agents"> & { readonly agents: ReadonlyArray<NoInfer<Name>> };
  readonly defaultAnnotationView?: AnnotationView;
}

export interface PluginDefinition {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly factories: ReadonlyArray<FactoryDefinition>;
}

/** What `definePlugin` makes: the shape the control plane and the worker load. */
export interface VerticalPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly factories: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly outputType: OutputType;
    readonly defaultRubricId: string;
    readonly approvalMode: "needs_human_approve" | "auto_approve";
    readonly autoApproveMinScore?: number;
    readonly reward?: RewardFormula;
    readonly improve?: Improve;
    readonly defaultAnnotationView?: AnnotationView;
    readonly workflow: AnyWorkflow;
    readonly agents: ReadonlyArray<typeof AgentSchema.Type>;
    /** For workers only: the control plane knows a run's version from the run. */
    readonly previousWorkflows?: ReadonlyArray<AnyWorkflow>;
  }>;
  readonly rubrics: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly passThreshold: number;
    readonly criteriaJson: string;
  }>;
  readonly arms: ReadonlyArray<{
    readonly id: string;
    readonly factoryId: string;
    readonly slug: string;
    readonly status: "active" | "candidate" | "retired";
    readonly configJson: string;
  }>;
}

const FIRST_VERSION = "1.0.0";

const rubricId = ({ id, rubric }: FactoryDefinition): string => rubric.id ?? `${id}-rubric`;

/** A factory on its own, for a file that defines one; it only checks the types. */
export const defineFactory = <const Name extends string = never>(factory: FactoryDefinition<Name>): FactoryDefinition<Name> => factory;

/** The vertical's default export. */
export const definePlugin = ({ id, name, version = FIRST_VERSION, factories }: PluginDefinition): VerticalPlugin => ({
  id,
  name,
  version,
  factories: factories.map((factory) => ({
    id: factory.id,
    name: factory.name,
    version: factory.version ?? FIRST_VERSION,
    outputType: factory.outputType,
    defaultRubricId: rubricId(factory),
    approvalMode: factory.approvalMode ?? "needs_human_approve",
    ...(factory.autoApproveMinScore === undefined ? {} : { autoApproveMinScore: factory.autoApproveMinScore }),
    ...(factory.reward ? { reward: factory.reward } : {}),
    ...(factory.improve ? { improve: factory.improve } : {}),
    ...(factory.defaultAnnotationView ? { defaultAnnotationView: factory.defaultAnnotationView } : {}),
    workflow: factory.workflow,
    agents: (factory.agents ?? []).map(({ tools, ...agent }) => ({ ...agent, ...(tools ? { tools: tools.map(({ name: tool }) => tool) } : {}) })),
    ...(factory.previousWorkflows ? { previousWorkflows: factory.previousWorkflows } : {}),
  })),
  // A rubric that several factories share is listed once.
  rubrics: [
    ...new Map(
      factories.map((factory) => [
        rubricId(factory),
        {
          id: rubricId(factory),
          name: factory.rubric.name ?? `${factory.name} rubric`,
          version: factory.rubric.version ?? FIRST_VERSION,
          passThreshold: factory.rubric.passMark,
          criteriaJson: JSON.stringify(factory.rubric.criteria),
        },
      ]),
    ).values(),
  ],
  arms: factories.flatMap((factory) =>
    factory.arms.map((arm) => ({
      id: arm.id ?? `${factory.id}-${arm.slug}`,
      factoryId: factory.id,
      slug: arm.slug,
      status: arm.status ?? "active",
      configJson: JSON.stringify(arm.config),
    })),
  ),
});
