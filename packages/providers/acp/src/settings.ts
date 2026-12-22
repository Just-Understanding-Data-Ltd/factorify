/** The settings of a session: which of an agent's own a turn may choose, and which it may never. */
import type { OptionDescriptor } from "@tx-agent-kit/provider-core";
import type { ConfigChoice, ConfigOption } from "./wire";

/**
 * Only these kinds are offered. An agent's modes decide what it may do without asking, so they are
 * never a choice, and nor is a setting that does not say what kind it is.
 */
const OFFERED = new Set(["thought_level", "model_config", "speed"]);
/** For an agent that files such a setting under a kind it is not. */
const DECIDES_WHAT_IT_MAY_DO = /permission|approv|sandbox|autopilot|auto.?run|trust|yolo|unattended|bypass|^mode$/i;

export const choicesOf = ({ options = [] }: ConfigOption): ReadonlyArray<ConfigChoice> =>
  options.flatMap((option) => ("value" in option ? [option] : option.options)).filter(({ value }) => value !== "");

export const modelOption = (options: ReadonlyArray<ConfigOption>): ConfigOption | undefined =>
  options.find(({ category }) => category === "model") ?? options.find(({ id }) => id === "model");

/** The settings of the session's current model. */
export const descriptorsOf = (options: ReadonlyArray<ConfigOption>, safeguards: ReadonlyArray<{ readonly id: string }>): ReadonlyArray<OptionDescriptor> =>
  options.flatMap((option): ReadonlyArray<OptionDescriptor> => {
    const { id, name, description, category = "", type, currentValue } = option;
    if (!OFFERED.has(category) || safeguards.some((safeguard) => safeguard.id === id)) return [];
    if (DECIDES_WHAT_IT_MAY_DO.test(id) || DECIDES_WHAT_IT_MAY_DO.test(name ?? "")) return [];
    const described = { id, label: name ?? id, ...(description ? { description } : {}) };
    if (type === "boolean") return [{ ...described, type, ...(typeof currentValue === "boolean" ? { currentValue } : {}) }];
    const choices = choicesOf(option).map((choice) => ({
      id: choice.value,
      label: choice.name ?? choice.value,
      ...(choice.description ? { description: choice.description } : {}),
      ...(choice.value === currentValue ? { isDefault: true } : {}),
    }));
    if (choices.length === 0) return [];
    return [{ ...described, type: "select", options: choices, ...(category === "thought_level" ? { role: "reasoning" as const } : {}) }];
  });
