import { type OptionDescriptor, type ProviderModel, reasoningOption } from "@tx-agent-kit/provider-core";
import { Option, type Schema } from "effect";
import { modelsIn } from "./protocol";

export const EFFORT = "reasoning_effort";
export const SERVICE_TIER = "service_tier";

/** The models of the account, without those Codex hides from its own picker; nothing when it sent no list. */
export const readModels = (answer: Schema.Json): Option.Option<ReadonlyArray<ProviderModel>> =>
  Option.map(modelsIn(answer), (models) =>
    models
      .filter(({ hidden }) => !hidden)
      .map(({ id, displayName, supportedReasoningEfforts = [], defaultReasoningEffort, serviceTiers = [] }) => {
        const levels = supportedReasoningEfforts.map(({ reasoningEffort, description }) => ({ id: reasoningEffort, description }));
        const tiers = serviceTiers.map((tier) => ({ id: tier.id, label: tier.name, ...(tier.description ? { description: tier.description } : {}) }));
        const options: ReadonlyArray<OptionDescriptor> = [
          ...(levels.length > 0 ? [reasoningOption(EFFORT, "Reasoning effort", levels, defaultReasoningEffort)] : []),
          ...(tiers.length > 0 ? [{ id: SERVICE_TIER, label: "Service tier", type: "select" as const, options: tiers }] : []),
        ];
        return { id, label: displayName ?? id, options };
      }),
  );
