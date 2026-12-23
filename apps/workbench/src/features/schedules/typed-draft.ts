import type { FactoryPayloadField } from "@factorify/application/control-plane/schemas";

/** What a field starts with: its default as text, else blank. */
export const initialDraftValue = (field: FactoryPayloadField): string =>
  field.defaultValue !== undefined ? String(field.defaultValue) : field.type === "boolean" ? "false" : "";

/**
 * Turns a typed payload draft into config JSON. A blank number or text field is left out (so
 * the factory default applies), never sent as 0 or an empty string.
 */
export const serializeTypedDraftToJson = (
  fields: ReadonlyArray<FactoryPayloadField>,
  draftValues: Readonly<Record<string, string>>,
): string => {
  const obj: Record<string, string | number | boolean> = {};
  for (const f of fields) {
    const raw = (draftValues[f.key] ?? initialDraftValue(f)).trim();
    if (f.type === "boolean") {
      obj[f.key] = raw === "true";
    } else if (raw.length === 0) {
      continue;
    } else if (f.type === "number") {
      const n = Number(raw);
      if (Number.isFinite(n)) obj[f.key] = n;
    } else {
      obj[f.key] = raw;
    }
  }
  return JSON.stringify(obj);
};
