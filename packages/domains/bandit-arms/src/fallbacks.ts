/** The fallbacks of an arm that is stored already: the one thing about it that its code may still change. */
import { isJsonObject } from "@factorify/runtime";
import type { Schema } from "effect";

const objectAt = (config: Schema.JsonObject, name: string): Schema.JsonObject => {
  const value = config[name];
  return isJsonObject(value) ? value : {};
};

/** `stored` with the fallbacks of `code`, when both name the same model. They were chosen for that one. */
const taken = (instance: "provider" | "instanceId", stored: Schema.JsonObject, code: Schema.JsonObject): Schema.JsonObject => {
  if (stored[instance] !== code[instance] || stored["model"] !== code["model"]) return stored;
  const { fallbacks: _, ...rest } = stored;
  return code["fallbacks"] === undefined ? rest : { ...rest, fallbacks: code["fallbacks"] };
};

/**
 * A stored arm's settings with the fallbacks that its code gives it now. Results were counted for the rest, which stays as
 * it is. A run in which a fallback answers counts for another arm, so who that is changes nothing that was counted here (INV-WF-167).
 */
export const withFallbacksOf = (stored: Schema.JsonObject, code: Schema.JsonObject): Schema.JsonObject => {
  const { agents: _, ...own } = taken("provider", stored, code);
  const [agents, inCode] = [objectAt(stored, "agents"), objectAt(code, "agents")];
  const names = [...new Set([...Object.keys(agents), ...Object.keys(inCode)])];
  const changed = Object.fromEntries(
    names.flatMap((name) => {
      const settings = taken("instanceId", objectAt(agents, name), objectAt(inCode, name));
      return name in agents || Object.keys(settings).length > 0 ? [[name, settings] as const] : [];
    }),
  );
  return { ...own, ...(stored["agents"] === undefined && Object.keys(changed).length === 0 ? {} : { agents: changed }) };
};
