/** What an arm sets for its factory's workflow, held against what the workflow says that it can. */
import type { Schema } from "effect";
import { ARM_WORDS } from "@factorify/sdk/factory-settings";
import { fieldsOf, whyItDoesNotFit, type WorkflowSchemas } from "@factorify/sdk/protocol";

const armWords: ReadonlySet<string> = new Set(ARM_WORDS);

/** Why the workflow cannot read an arm with these settings, so that each of its runs would fail. Undefined when it can, as far as anybody knows. */
export const armMisfit = ({ settings }: WorkflowSchemas, config: Schema.JsonObject): string | undefined => settings && whyItDoesNotFit(settings, config);

/** The names of the settings that a workflow has. None while nobody knows them. */
export const settingNames = ({ settings }: WorkflowSchemas): ReadonlyArray<string> => (settings ? fieldsOf(settings).map(({ name }) => name) : []);

/** Those that mean something else in every arm. */
export const reservedNames = (schemas: WorkflowSchemas): ReadonlyArray<string> => settingNames(schemas).filter((name) => armWords.has(name));

/** What an arm sets that its workflow does not have, so that most likely nothing reads it. */
export const strayNames = (schemas: WorkflowSchemas, config: Schema.JsonObject): ReadonlyArray<string> => {
  const names = settingNames(schemas);
  return schemas.settings ? Object.keys(config).filter((name) => !names.includes(name) && !armWords.has(name)) : [];
};
