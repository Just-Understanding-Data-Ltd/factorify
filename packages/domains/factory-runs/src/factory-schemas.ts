/**
 * What a factory's workflow says of its runs and arms, as its vertical said it when it was last loaded, and whether what
 * a run is asked for fits that. What nobody said is not known, and refuses nothing (INV-WF-124, INV-WF-126).
 *
 * The domain of factories depends on this one, so its table is read here as SQL text.
 */
import { sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { whyItDoesNotFit, type WorkflowSchemas, WorkflowSchemasSchema } from "@factorify/sdk/protocol";

const decodeSchemas = Schema.decodeUnknownOption(Schema.fromJsonString(WorkflowSchemasSchema));
const decodeRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ payload_schema_json: Schema.String })));

/** What a factory's row holds of them. */
export const declaredSchemas = (schemasJson: string): WorkflowSchemas => Option.getOrElse(decodeSchemas(schemasJson), () => ({}));

/** Those of the factory with this id. */
export const schemasOf = (db: ControlPlaneSqlite, factoryId: string): WorkflowSchemas => {
  const [factory] = decodeRows(db.all(sql`SELECT payload_schema_json FROM factories WHERE id = ${factoryId}`));
  return factory ? declaredSchemas(factory.payload_schema_json) : {};
};

/**
 * Says why a run of the factory could only fail with an input, as the rest of a sentence about it: 'does not fit what
 * "news" takes: ...'. Undefined when the input fits, as far as anybody knows. The factory is read once, for any number of inputs.
 */
export const inputMisfit = (db: ControlPlaneSqlite, factoryId: string) => {
  const { input } = schemasOf(db, factoryId);
  return (given: Schema.Json): string | undefined => {
    const why = input && whyItDoesNotFit(input, given);
    return why === undefined ? undefined : `does not fit what "${factoryId}" takes: ${why}`;
  };
};
