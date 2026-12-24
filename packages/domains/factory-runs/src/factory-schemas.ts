/**
 * What a factory's workflow says of its runs and arms, as its vertical said it when it was last loaded, and whether what
 * a run is asked for fits that. What nobody said is not known, and refuses nothing (INV-WF-124, INV-WF-126).
 *
 * The domain of factories depends on this one, so its table is read here as SQL text.
 */
import { sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { type ControlPlaneSqlite, decodeJson } from "@factorify/runtime";
import { alternativesOf, fieldsOf, whyItDoesNotFit, type WorkflowSchemas, WorkflowSchemasSchema } from "@factorify/sdk/protocol";

const decodeSchemas = Schema.decodeUnknownOption(Schema.fromJsonString(WorkflowSchemasSchema));
const decodeRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ payload_schema_json: Schema.String })));

/** What a factory's row holds of them. */
export const declaredSchemas = (schemasJson: string): WorkflowSchemas => Option.getOrElse(decodeSchemas(schemasJson), () => ({}));

/** Those of the factory with this id. */
export const schemasOf = (db: ControlPlaneSqlite, factoryId: string): WorkflowSchemas => {
  const [factory] = decodeRows(db.all(sql`SELECT payload_schema_json FROM factories WHERE id = ${factoryId}`));
  return factory ? declaredSchemas(factory.payload_schema_json) : {};
};

const takesNoText = Schema.is(Schema.Struct({ type: Schema.Literals(["number", "integer", "boolean", "array", "object", "null"]) }));

/**
 * Makes the input of a run from texts by their headings, such as a line of a CSV. A heading names a field of the
 * workflow's input whatever its case. Where the workflow takes no text, it is given the number, the yes or no or the list
 * that is written there, and nothing where nothing is. What cannot be read as one stays a text, and `inputMisfit` says
 * so. The factory is read once, for any number of lines.
 */
export const inputFromTexts = (db: ControlPlaneSqlite, factoryId: string) => {
  const { input } = schemasOf(db, factoryId);
  const fields = input ? fieldsOf(input) : [];
  const noText = new Set(input && fields.flatMap(({ name, schema }) => (alternativesOf({ ...input, schema }).every(takesNoText) ? [name] : [])));
  const inAnyCase = new Map(fields.map(({ name }) => [name.toLowerCase(), name]));
  return (texts: ReadonlyMap<string, string>): Schema.JsonObject =>
    Object.fromEntries(
      [...texts].flatMap(([heading, text]) => {
        const meant = inAnyCase.get(heading.toLowerCase());
        // One that is written as its field goes first.
        const name = meant === undefined || texts.has(meant) ? heading : meant;
        if (!noText.has(name)) return [[name, text]];
        // A spreadsheet writes TRUE.
        const written = /^(true|false)$/i.test(text) ? text.toLowerCase() : text;
        return text === "" ? [] : [[name, Option.getOrElse(decodeJson(written), () => text)]];
      }),
    );
};

/** SQLite reads no JSON of more than 1000 levels, and an input is some levels down in what is kept of its run. */
const MOST_LEVELS = 500;

const isTooDeep = (given: Schema.Json): boolean => {
  let level: ReadonlyArray<Schema.Json> = [given];
  for (let depth = 0; depth < MOST_LEVELS && level.length > 0; depth += 1) {
    level = level.flatMap((value) => (typeof value === "object" && value !== null ? Object.values(value) : []));
  }
  return level.length > 0;
};

/**
 * Says why a run of the factory could only fail with an input, as the rest of a sentence about it: 'does not fit what
 * "news" takes: ...'. Undefined when the input fits, as far as anybody knows. The factory is read once, for any number of inputs.
 *
 * One that is nested too deep is refused whatever the factory takes: it would fail the search for the next run, and so
 * hold up every run there is (INV-DISPATCH-104).
 */
export const inputMisfit = (db: ControlPlaneSqlite, factoryId: string) => {
  const { input } = schemasOf(db, factoryId);
  return (given: Schema.Json): string | undefined => {
    if (isTooDeep(given)) return `is nested more than ${MOST_LEVELS} levels deep`;
    const why = input && whyItDoesNotFit(input, given);
    return why === undefined ? undefined : `does not fit what "${factoryId}" takes: ${why}`;
  };
};
