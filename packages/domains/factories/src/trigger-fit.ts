/** Whether the workflow of a factory can read what a schedule or a webhook starts its runs with. */
import type { Schema } from "effect";
import { inputMisfit, schemasOf } from "@domains/factory-runs";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { fieldsOf, inPart, whyItDoesNotFit } from "@factorify/sdk/protocol";
import type { WebhookPayloadMapEntry } from "./webhook-trigger-schema";

/** Says why the runs of a schedule with these values could only fail. They are the input of each run, and change the settings of its arm. */
export const scheduleMisfit = (db: ControlPlaneSqlite, factoryId: string) => {
  const { settings } = schemasOf(db, factoryId);
  const misfit = inputMisfit(db, factoryId);
  return (values: Schema.JsonObject): string | undefined => {
    const setting = settings && whyItDoesNotFit(inPart(settings), values);
    const why = misfit(values) ?? (setting === undefined ? undefined : `does not fit the settings of "${factoryId}": ${setting}`);
    return why === undefined ? undefined : `What it starts its runs with ${why}`;
  };
};

/** Why the factory could read no delivery that goes through this map. Without a map the whole body is the input, of which nothing is known. */
export const payloadMapMisfit = (db: ControlPlaneSqlite, factoryId: string, map: ReadonlyArray<WebhookPayloadMapEntry>): string | undefined => {
  const { input } = schemasOf(db, factoryId);
  if (!input || map.length === 0) return undefined;
  const fields = fieldsOf(input);
  const missing = fields.filter(({ name, isRequired }) => isRequired && !map.some(({ targetField }) => targetField === name));
  if (missing.length > 0) return `Its payload map gives no ${missing.map(({ name }) => `"${name}"`).join(", ")}, which "${factoryId}" needs`;
  for (const { targetField, fallback } of map) {
    const field = fields.find(({ name }) => name === targetField);
    const why = field && fallback !== undefined ? whyItDoesNotFit({ ...input, schema: field.schema }, fallback) : undefined;
    if (why !== undefined) return `The fallback of "${targetField}" in its payload map does not fit what "${factoryId}" takes: ${why}`;
  }
  return undefined;
};
