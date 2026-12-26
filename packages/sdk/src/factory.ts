/** A factory: a workflow, what its work is judged by, and the ways of doing it that are tried. Checked against the workflow, with everything filled in that it leaves out. */
import type { ReasoningLevel } from "@factorify/provider-core/model";
import { Effect, type Layer, Schema } from "effect";
import type { Agent } from "./agent";
import type { Settings } from "./arm-settings";
import { type AnyDefinition, type EffectDefinition, effectWorkflow, type RunServices } from "./effect-definition";
import { type ApprovalMode, type ArmStatus, type Improve, inWords, type RewardFormula, type SupervisorSettings, type Unit } from "./factory-settings";
import type { CommonFileType } from "./file-types";
import { typeNamedBy } from "./output";
import { type Answerer, DEFAULT_PASS_MARK, type ReviewSettings } from "./protocol";
import type { Criteria, RubricCriterion } from "./rubric";
import type { WrittenSettings } from "./settings";
import type { AnyWorkflow, Workflow } from "./workflow";

interface ArmItself {
  /** What its runs are counted under: `<factory id>-<its name>` by default. Runs of before stay with the id they had. */
  readonly id?: string;
  /** "active", the default, is tried by new runs. A "candidate" waits for a person to make it active, and a "retired" one is not tried any more. */
  readonly status?: ArmStatus;
  /** The provider, by its id, of agents that name none. "claude" by default. */
  readonly provider?: string;
  /** The model of agents that name none. The provider's own by default. */
  readonly model?: string;
  /** How much agents think that do not say so themselves. */
  readonly reasoning?: ReasoningLevel;
  /** Who answers for agents that name none when that model has no room left, in this order: `[{ instanceId: "codex", model: "gpt-5.5" }]`. */
  readonly fallbacks?: ReadonlyArray<Answerer>;
}
interface SetsAgents<AgentName extends string> {
  /** What it changes of the workflow's agents: `{ writer: { reasoning: "low" } }`. The rest of each agent stays as it is. */
  readonly agents?: { readonly [Name in AgentName]?: WrittenSettings };
}
interface SetsSettings<S> {
  /** Its values for the workflow's `settings`. Those that have a default can be left out. */
  readonly settings: S;
}
/** Nothing where the workflow has none, so that a setting or an agent it lacks is an error. */
type SetsAgentsOf<AgentName extends string> = [AgentName] extends [never] ? Record<never, never> : SetsAgents<AgentName>;
type SetsSettingsOf<S> = [keyof S] extends [never] ? Record<never, never> : Record<never, never> extends S ? Partial<SetsSettings<S>> : SetsSettings<S>;

/**
 * What a factory makes, as a media type. An editor suggests the common ones; any other `kind/format` will do too.
 * It names the file that a workflow's text is kept in.
 */
export type OutputType = CommonFileType | "image/carousel" | "web/bundle" | (`${string}/${string}` & Record<never, never>);

/** Only listed agents: without a list, `never`, no name will do. */
type ReplacedAgents<Name extends string> = [Name] extends [never] ? { readonly [name: string]: never } : { readonly [N in Name]?: WrittenSettings };

/** An arm's settings as they are stored, all beside each other: the ones named here change its agents, and the rest are the workflow's own. */
export interface ArmConfig<Name extends string = string> {
  /** The provider instance for agents that name none, "claude" by default, and its model and reasoning. */
  readonly provider?: string;
  readonly model?: string;
  readonly reasoning?: ReasoningLevel;
  /** Who answers for these when that model has no room left. */
  readonly fallbacks?: ReadonlyArray<Answerer>;
  /** Changes what these agents are set to: `{ writer: { reasoning: "low" } }`. */
  readonly agents?: ReplacedAgents<Name>;
  readonly [setting: string]: Schema.Json | ReplacedAgents<Name> | ReadonlyArray<Answerer> | undefined;
}
/** An arm in the old form, in a list. */
interface ListedArm<ArmName extends string, AgentName extends string> {
  readonly slug: ArmName;
  readonly id?: string;
  readonly status?: ArmStatus;
  readonly config: ArmConfig<AgentName>;
}

/**
 * A list, as the older form has it. It is not said as a `ReadonlyArray`, because beside one of those the type checker
 * reports a mistake in the newer form on the whole of a field that can be left out, and not where it is. Nor does it say
 * that a list has a length, or a criterion of that name would be taken for it.
 */
interface ListOf<A> extends Iterable<A> {
  readonly [place: number]: A;
}

interface Rubric {
  /** `<factory id>-rubric` by default. Two factories may give the same rubric, under one id. */
  readonly id?: string;
  /** `<factory name> rubric` by default. */
  readonly name?: string;
  readonly version?: string;
  /** The score, 0 to 100, from which work passes. */
  readonly passMark: number;
  /**
   * What the score is made of, each under its id. Only a judge that goes by criterion reads them: leave them out when
   * the judge gives one score for the whole work, because nothing would check them.
   */
  readonly criteria?: Criteria | ListOf<RubricCriterion>;
}

/** The agent that looks after a factory, with tools of its own when it has any. */
export interface FactorySupervisor extends Omit<SupervisorSettings, "agent"> {
  readonly agent: Agent;
}

/** What the old form said here, and the workflow or another field says now. It still counts where it is given. */
interface OldFields<AgentName extends string> {
  /** @deprecated The workflow says it, in its own `output`: `TextOf("text/csv")`. */
  readonly outputType?: OutputType;
  /** @deprecated The workflow lists its `agents`. */
  readonly agents?: ReadonlyArray<Agent<AgentName>>;
  /** @deprecated Say it as `approval`. */
  readonly approvalMode?: ApprovalMode;
  /** @deprecated Say it as `approval: { from: 90 }`. */
  readonly autoApproveMinScore?: number;
}

/** An earlier version of a workflow that was made with `Workflow.make`, with its code. */
interface PreviousDefinition<LE> {
  readonly workflow: AnyDefinition;
  readonly layer: Layer.Layer<never, LE, RunServices>;
  readonly settings?: Settings;
}
/** One of Effect's own comes with its code. One that `workflow` made has it inside. */
type CarriedOutBy<I, O, S extends object, AgentName extends string, LE> =
  | {
      /** Carries out its runs. It says what a run takes, what comes out, which agents it asks and what an arm may set. */
      readonly workflow: Workflow<I, O, S, AgentName>;
      readonly layer?: never;
    }
  | {
      /** Carries out its runs. It says what a run takes and what comes out; `layer` is its code, and `agents` and `settings` say the rest. */
      readonly workflow: EffectDefinition<I, O>;
      /** What `toLayer` made of its code, with the layers of the services it uses. A worker builds it once, for all runs. */
      readonly layer: Layer.Layer<never, LE, RunServices>;
    };
interface FactoryItself<AgentName extends string, Fields extends Settings, LE> extends OldFields<AgentName> {
  /** What an arm may set, for a workflow of Effect's: its code reads them with `(yield* RunContext).settings(...)`. */
  readonly settings?: Fields;
  /** Versions of the workflow that runs under way were made with. Workers go on carrying them out; new runs use `workflow`. Remove one when its runs have all ended. */
  readonly previousWorkflows?: ReadonlyArray<AnyWorkflow | PreviousDefinition<LE>>;
  /**
   * What its runs, arms, schedules, webhooks and the page `review/<id>.ts` belong to. The workflow's name by default, so
   * only a second factory for the same workflow needs one. When it changes, all of these are left with the old id.
   */
  readonly id?: string;
  /** What people read. The id in words by default: `short-article` is "Short article". */
  readonly name?: string;
  /** Kept with every run, to tell results of before a change from those after it. "1.0.0" by default. */
  readonly version?: string;
  /**
   * Who approves its work. "person", the default: every review waits for one. "auto": a review passes by itself unless the
   * last verdict turned the work down, or with `{ from: 90 }` from that score on, and waits otherwise. "afterwards": no
   * review waits and no verdict fails a run, and a person approves or rejects each result once it is there. Whoever runs
   * the factory can choose another one in the workbench.
   */
  readonly approval?: "person" | "auto" | "afterwards" | { readonly from: number };
  /** What its work is judged by. Without it, work passes from a score of 85. */
  readonly rubric?: Rubric;
  /** What a finished run earns its arm. By default its score, or everything when nothing scored it. */
  readonly reward?: RewardFormula;
  /** Lets Factorify propose better instructions for these agents, as arms that wait for a person to make them active. Nothing is proposed without it. */
  readonly improve?: Omit<Improve, "agents"> & { readonly agents: ReadonlyArray<NoInfer<AgentName>> };
  /**
   * An agent that looks after the factory, in one conversation that goes on. As often as `every` says it looks at what is
   * new. When something is wrong it stops the factory, mends the code and starts it again, and you are told. Nobody looks without it.
   */
  readonly supervisor?: FactorySupervisor;
  /** Settings of its review page, which people can change in the workbench. The page itself, when it has one of its own, is `review/<id>.ts`. */
  readonly review?: Partial<ReviewSettings>;
  /** What one good run makes, such as `{ name: "article" }`. The costs of the work are told for each. Without it they are only told in all. */
  readonly unit?: Unit;
}
interface HasArms<S, AgentName extends string, ArmName extends string> {
  /**
   * The ways of doing the work that are tried, by their names. More runs go to the arms that do better. When this is left
   * out there is one, "baseline", that changes nothing. With `{}` there is none. An arm that is stored keeps its settings,
   * because results were counted for them: to change them, name another arm.
   */
  readonly arms:
    | { readonly [Name in ArmName]: ArmItself & SetsAgentsOf<NoInfer<AgentName>> & SetsSettingsOf<NoInfer<S>> }
    | ListOf<ListedArm<ArmName, NoInfer<AgentName>>>;
}
/** What an arm sets: by the factory's own `settings` where it has them, or else by the workflow's. */
type SetBy<S, Fields extends Settings> = [keyof Fields] extends [never] ? S : Schema.Struct.Encoded<Fields>;
/** Arms can be left out when there is no setting without a default. */
type MayHaveArms<S, AgentName extends string, ArmName extends string> = Record<never, never> extends S ? Partial<HasArms<S, AgentName, ArmName>> : HasArms<S, AgentName, ArmName>;
/** What `defineFactory` takes. */
export type FactoryDefinition<I, O, S extends object, AgentName extends string, ArmName extends string, Fields extends Settings = Record<never, never>, LE = never> = CarriedOutBy<
  I,
  O,
  S,
  AgentName,
  LE
> &
  FactoryItself<AgentName, Fields, LE> &
  MayHaveArms<SetBy<S, Fields>, AgentName, ArmName>;

/** A factory with nothing left out. `definePlugin` also takes one that is written like this by hand, as factories were before `defineFactory` filled them in. */
export interface AnyFactory {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly outputType: OutputType;
  readonly workflow: AnyWorkflow;
  readonly agents?: ReadonlyArray<Agent>;
  readonly previousWorkflows?: ReadonlyArray<AnyWorkflow>;
  readonly rubric: Omit<Rubric, "criteria"> & { readonly criteria: ReadonlyArray<RubricCriterion> };
  readonly arms: ReadonlyArray<ListedArm<string, string>>;
  readonly approvalMode?: ApprovalMode;
  readonly autoApproveMinScore?: number;
  readonly reward?: RewardFormula;
  readonly improve?: Improve;
  readonly supervisor?: FactorySupervisor;
  readonly review?: Partial<ReviewSettings>;
  readonly unit?: Unit;
}
/** A factory, known by what a run of it takes, what it answers with, and its arms. `runChild`, `testFactory` and `definePlugin` take it. */
export interface Factory<Input, Output, ArmName extends string> extends AnyFactory {
  readonly version: string;
  readonly workflow: Workflow<Input, Output>;
  readonly agents: ReadonlyArray<Agent>;
  readonly rubric: Required<AnyFactory["rubric"]>;
  readonly arms: ReadonlyArray<Required<Omit<ListedArm<string, string>, "config">> & { readonly config: Schema.JsonObject }>;
  readonly approvalMode: ApprovalMode;
  /** For the type checker alone: the names of its arms. */
  readonly "~arms"?: ArmName;
}

/** One of a factory's arms. A name that none of them has is a mistake in the code that gives it. */
export const armNamed = ({ id, arms }: Pick<Factory<never, never, never>, "id" | "arms">, name: string) => {
  const found = arms.find(({ slug }) => slug === name);
  return found ? Effect.succeed(found) : Effect.die(`The factory "${id}" has no arm "${name}". Its arms: ${arms.map(({ slug }) => slug).join(", ") || "none"}`);
};

const FIRST_VERSION = "1.0.0";
const APPROVAL = { person: "needs_human_approve", auto: "auto_approve", afterwards: "review_after" } as const;

interface GivenArm extends ArmItself {
  readonly settings?: object;
  readonly agents?: object;
}
type GivenArms = { readonly [name: string]: GivenArm } | ListOf<AnyFactory["arms"][number]>;
/** Either form, once its types have been checked. */
interface Given extends OldFields<string>, Pick<FactoryItself<string, never, never>, "id" | "name" | "version" | "approval" | "rubric" | "reward" | "supervisor" | "review" | "unit"> {
  readonly improve?: Improve;
  readonly arms?: GivenArms;
  readonly previousWorkflows?: ReadonlyArray<AnyWorkflow>;
}

const isOutputType = Schema.is(Schema.TemplateLiteral([Schema.String, "/", Schema.String]));
const readConfig = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const armsOf = (factoryId: string, arms: GivenArms) => {
  const listed = Symbol.iterator in arms
    ? [...arms]
    // Its settings are stored beside each other, with what it changes of the agents.
    : Object.entries(arms).map(([slug, { id, status, settings, ...agents }]) => ({ slug, id, status, config: { ...agents, ...settings } }));
  return listed.map(({ slug, id = `${factoryId}-${slug}`, status = "active", config }) => ({ slug, id, status, config: readConfig(JSON.stringify(config)) }));
};

const criteriaOf = (criteria: Criteria | ListOf<RubricCriterion>): ReadonlyArray<RubricCriterion> =>
  Symbol.iterator in criteria
    ? [...criteria]
    : Object.entries(criteria).map(([id, { label, weight = 1, blocker = false }]) => ({ id, label, weight, hardBlocker: blocker }));

const approvalOf = ({ approval = "person", approvalMode, autoApproveMinScore }: Given) => {
  // The types say it too, but nothing checks those before a vertical is loaded.
  if (typeof approval === "string" ? !Object.hasOwn(APPROVAL, approval) : !Number.isFinite(approval.from)) {
    throw new TypeError(`A factory has the approval ${JSON.stringify(approval)}. It must be "person", "auto", "afterwards", or a score from which work passes by itself, such as { from: 90 }`);
  }
  const [mode, minScore] = typeof approval === "string" ? [APPROVAL[approval]] : [APPROVAL.auto, approval.from];
  const from = autoApproveMinScore ?? minScore;
  return { approvalMode: approvalMode ?? mode, ...(from === undefined ? {} : { autoApproveMinScore: from }) };
};

/** The type that a workflow says its text or its file has. */
const outputTypeOf = ({ schemas }: AnyWorkflow): OutputType | undefined => {
  const output = schemas?.().output;
  const type = output && typeNamedBy(output);
  return isOutputType(type) ? type : undefined;
};

/** Fill in what a factory leaves out. One that is complete stays as it is. */
export const complete = <W extends AnyWorkflow>({ workflow, ...given }: Given & { readonly workflow: W }) => {
  const { id = workflow.name, name = inWords(id), version = FIRST_VERSION, rubric = { passMark: DEFAULT_PASS_MARK }, arms = { baseline: {} } } = given;
  // The factory's own list says more of an agent that both name.
  const agents = new Map([...(workflow.agents ?? []), ...(given.agents ?? [])].map((agent) => [agent.name, agent]));
  return {
    id,
    name,
    version,
    workflow,
    previousWorkflows: given.previousWorkflows ?? [],
    outputType: given.outputType ?? outputTypeOf(workflow) ?? "text/markdown",
    agents: [...agents.values()],
    rubric: {
      id: rubric.id ?? `${id}-rubric`,
      name: rubric.name ?? `${name} rubric`,
      version: rubric.version ?? FIRST_VERSION,
      passMark: rubric.passMark,
      criteria: criteriaOf(rubric.criteria ?? {}),
    },
    arms: armsOf(id, arms),
    ...approvalOf(given),
    ...(given.reward ? { reward: given.reward } : {}),
    ...(given.improve ? { improve: given.improve } : {}),
    ...(given.supervisor ? { supervisor: given.supervisor } : {}),
    ...(given.review ? { review: given.review } : {}),
    ...(given.unit ? { unit: given.unit } : {}),
  };
};

/** The types say it too, but nothing checks those before a vertical is loaded. */
export const mustHaveCode = (workflow: object) => {
  if (!("_tag" in workflow)) return;
  const name = String(workflow._tag);
  throw new TypeError(`The workflow "${name}" is made with Workflow.make, so its factory needs its code too: layer: ${name}.toLayer(...)`);
};

/**
 * Define a factory: a workflow, what its work is judged by, and the ways of doing it that are tried.
 *
 * ```ts
 * export const editorial = defineFactory({
 *   workflow: article, // workflow("article", { version: 1, input, agents: [Writer, Critic], settings: { tone } }, ...)
 *   rubric: {
 *     passMark: 85,
 *     criteria: { true: { label: "Every fact is true", weight: 3, blocker: true }, clear: { label: "Easy to follow" } },
 *   },
 *   arms: {
 *     direct: { settings: { tone: "direct" } },
 *     dry: { settings: { tone: "dry" }, agents: { writer: { reasoning: "high" } } },
 *   },
 * });
 * ```
 *
 * The workflow says what only its code can know: what a run takes and answers, its agents, and the settings that an arm
 * may vary. The types hold the factory to that. A test takes the factory with `testFactory`, another workflow runs it
 * with `runChild`, and `definePlugin` puts it into a vertical.
 */
export const defineFactory = <
  I,
  O,
  S extends object,
  const AgentName extends string = never,
  const ArmName extends string = "baseline",
  Fields extends Settings = Record<never, never>,
  LE = never,
>(
  factory: FactoryDefinition<I, O, S, AgentName, ArmName, Fields, LE>,
): Factory<I, O, ArmName> => {
  const { settings, agents } = factory;
  const previousWorkflows = factory.previousWorkflows?.map((each) => ("layer" in each ? effectWorkflow({ agents, ...each }) : each)) ?? [];
  if (factory.layer !== undefined) {
    const { workflow, layer } = factory;
    return complete<Workflow<I, O, never, AgentName>>({ ...factory, workflow: effectWorkflow({ workflow, layer, agents, settings }), previousWorkflows });
  }
  mustHaveCode(factory.workflow);
  return complete({ ...factory, workflow: factory.workflow, previousWorkflows });
};
