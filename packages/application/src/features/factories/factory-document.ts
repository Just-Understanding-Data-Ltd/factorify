/** One factory as one typed document, made of what its vertical said when it was loaded and of what people changed since. */
import { Array as Arr, Result, Struct } from "effect";
import { armMisfit, type BanditArmRow, toBanditState } from "@domains/bandit-arms";
import { approvalOf, type FactoryRow, type FactoryStop, improveOf, rewardOf, supervisorOf } from "@domains/factories";
import { declaredAgents, declaredSchemas } from "@domains/factory-runs";
import { criteriaOf, type RubricRow } from "@domains/rubrics";
import { parseJsonObject } from "@factorify/runtime";
import { ARM_WORDS, resultTypes } from "@factorify/sdk/factory-settings";
import { jsonSchemaOf, type ReviewSettings, type WorkflowSchemas } from "@factorify/sdk/protocol";
import { readArm } from "@factorify/sdk/settings";
import type { AnswerOf } from "../../platform/contract";
import { oneLine } from "../../platform/words";
import type { getFactory } from "./contract";

type FactoryDocument = AnswerOf<typeof getFactory>;

/** What an arm changes of the agents, apart from what it sets of the workflow's own. */
const armOf = (arm: BanditArmRow, schemas: WorkflowSchemas): FactoryDocument["arms"][number] => {
  const config = parseJsonObject(arm.config_json);
  const forAgents = readArm(config);
  const misfits = [...(Result.isFailure(forAgents) ? [oneLine(forAgents.failure)] : []), ...Arr.fromNullishOr(armMisfit(schemas, config))];
  return {
    id: arm.id,
    name: arm.slug,
    status: toBanditState(arm).status,
    ...Result.getOrElse(forAgents, () => ({})),
    settings: Struct.omit(config, ARM_WORDS),
    ...(misfits.length > 0 ? { misfit: misfits.join(". ") } : {}),
  };
};

/** What comes out. A factory whose code gives no type has "text/markdown" too, so by itself that says nothing. */
const outputOf = ({ output }: WorkflowSchemas, textType: string): FactoryDocument["output"] => {
  if (output) return { types: resultTypes(output, textType), schema: jsonSchemaOf(output) };
  return textType === "text/markdown" ? null : { types: [textType], schema: null };
};

/** What its code does not say is null, never a guess (INV-WF-129). */
export const factoryDocument = (
  factory: FactoryRow,
  { rubric, arms, review, stopped }: {
    readonly rubric: RubricRow | undefined;
    readonly arms: ReadonlyArray<BanditArmRow>;
    readonly review: ReviewSettings;
    readonly stopped: FactoryStop | null;
  },
): FactoryDocument => {
  const schemas = declaredSchemas(factory.payload_schema_json);
  const { workflow_name: name, workflow_version: version } = factory;
  return {
    id: factory.id,
    name: factory.name,
    version: factory.version,
    vertical: factory.plugin_id,
    workflow: name === null || version === null ? null : { name, version },
    input: schemas.input ? jsonSchemaOf(schemas.input) : null,
    output: outputOf(schemas, factory.output_type),
    unit: factory.unit_name === null ? null : { name: factory.unit_name },
    settings: schemas.settings ? jsonSchemaOf(schemas.settings) : null,
    agents: declaredAgents(factory.agents_json),
    rubric: rubric ? { id: rubric.id, name: rubric.name, version: rubric.version, passMark: rubric.pass_threshold, criteria: criteriaOf(rubric.criteria_json) } : null,
    arms: arms.map((arm) => armOf(arm, schemas)),
    approval: approvalOf(factory),
    stopped,
    reward: rewardOf(factory) ?? null,
    improve: improveOf(factory) ?? null,
    supervisor: supervisorOf(factory) ?? null,
    review,
  };
};
