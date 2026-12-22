/** What T3 Code's own provider instances offer, as models of one provider. */
import { type OptionDescriptor, type ProviderModel, reasoningOption } from "@tx-agent-kit/provider-core";
import { Effect, Schema } from "effect";
import type { Mcp } from "./mcp";
import type { T3Error } from "./server";

const Option = Schema.Struct({
  id: Schema.String,
  values: Schema.Array(Schema.Union([Schema.String, Schema.Boolean])),
  default: Schema.optional(Schema.Union([Schema.String, Schema.Boolean])),
});

const Capabilities = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      providerInstanceId: Schema.String,
      displayName: Schema.optional(Schema.NullOr(Schema.String)),
      models: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.optional(Schema.String), options: Schema.optional(Schema.Array(Option)) })),
    }),
  ),
});

/** T3 tells the settings' ids and not what they mean. */
const REASONING = /^(?:reasoning|effort|thinking)(?:_?(?:effort|level))?$/i;
/** An agent's own mode, which can skip approvals, is an option too, so only what is known to be harmless is offered. */
const HARMLESS = new Map([
  ["fastMode", "Fast mode"],
  ["thinking", "Thinking"],
  ["contextWindow", "Context window"],
  ["serviceTier", "Service tier"],
]);

const descriptorOf = ({ id, values, default: chosen }: typeof Option.Type): ReadonlyArray<OptionDescriptor> => {
  const choices = values.flatMap((value) => (typeof value === "string" ? [{ id: value }] : []));
  if (choices.length > 0 && REASONING.test(id)) return [reasoningOption(id, "Reasoning", choices, typeof chosen === "string" ? chosen : undefined)];
  const label = HARMLESS.get(id);
  if (label === undefined || values.length === 0) return [];
  if (choices.length === 0) return [{ id, label, type: "boolean", ...(typeof chosen === "boolean" ? { currentValue: chosen } : {}) }];
  return [{ id, label, type: "select", options: choices.map((choice) => ({ id: choice.id, label: choice.id, ...(choice.id === chosen ? { isDefault: true } : {}) })) }];
};

/** The models T3 lists. Without `search` it leaves some out: old ones, and all but a few of a long list. */
export const listModels = (mcp: Mcp, search?: string): Effect.Effect<ReadonlyArray<ProviderModel>, T3Error> =>
  Effect.map(mcp.call("orchestrator_capabilities", search === undefined ? {} : { search }, Capabilities), ({ providers }) =>
    providers.flatMap(({ providerInstanceId, displayName, models }) =>
      models.map((model) => ({
        id: `${providerInstanceId}/${model.id}`,
        label: `${displayName ?? providerInstanceId}: ${model.label ?? model.id}`,
        options: (model.options ?? []).flatMap(descriptorOf),
      })),
    ),
  );

/** T3's names for a model of ours. */
export const parseModel = (model: string): { readonly instanceId: string; readonly model: string } | undefined => {
  const [, instanceId, name] = /^([^/]+)\/(.+)$/.exec(model) ?? [];
  return instanceId === undefined || name === undefined ? undefined : { instanceId, model: name };
};
