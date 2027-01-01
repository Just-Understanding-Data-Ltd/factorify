import type { NamedAgent } from "@factorify/sdk/settings";
import type { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { FormDialog } from "@wb/components/ui/dialog";
import { Input } from "@wb/components/ui/input";
import { LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { agentForm, chooseInstance, chooseModel, chooseOption, chooseReasoning, withSettings } from "@wb/lib/arm-agents";
import type { BanditArmRow, ProviderCredentialView } from "@wb/lib/types";

type Choice = { readonly value: string; readonly label: string };

/** What a provider is called; one that shares its name with another says its id as well. */
const providerName = (providers: ReadonlyArray<ProviderCredentialView>, id: string): string => {
  const name = providers.find(({ providerId }) => providerId === id)?.displayName;
  if (name === undefined) return id;
  return providers.some(({ displayName, providerId }) => displayName === name && providerId !== id) ? `${name} (${id})` : name;
};

/** Sets each agent of an arm's factory from what the providers offer, and saves the result as a new arm. */
export const ArmAgentsModal = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly arm: BanditArmRow;
    /** What the arm's factory is called. */
    readonly factory: string;
    /** The names that its arms have. */
    readonly taken: ReadonlyArray<string>;
    readonly agents: ReadonlyArray<NamedAgent>;
    readonly providers: ReadonlyArray<ProviderCredentialView>;
    readonly slug: string;
    readonly config: Schema.JsonObject;
    readonly saving: boolean;
    /** Why it was not saved, until something is changed. */
    readonly refusal: string | null;
    readonly onSlug: (slug: string) => Msg;
    readonly onConfig: (config: Schema.JsonObject) => Msg;
    readonly onSave: Msg;
    readonly onClose: Msg;
  },
) => {
  const { arm, config, providers } = opts;
  const isTaken = opts.taken.includes(opts.slug.trim());

  const choose = (field: {
    readonly of: string;
    readonly label: string;
    readonly value: string;
    readonly inherited: string;
    readonly choices: ReadonlyArray<Choice>;
    readonly onChange: (value: string) => Msg;
  }) => {
    const { of, label, value, inherited, choices, onChange } = field;
    const listed = value === "" || choices.some((choice) => choice.value === value) ? choices : [...choices, { value, label: `${value} (not listed)` }];
    return LabelledField(
      h,
      { label, key: `${of} ${label}` },
      NativeSelect(h, { class: "w-full", value, onChange: (event) => onChange(event.value) }).children(nativeSelectOptions(h, [{ value: "", label: inherited }, ...listed])),
    );
  };

  const section = (agent: NamedAgent | undefined) => {
    const form = agentForm(config, agent, providers);
    const { set, inherited, models } = form;
    const who = agent?.name ?? "Every agent";
    const change = (settings: typeof set) => opts.onConfig(withSettings(config, agent, settings));
    return h.section.key(who).attrs({ role: "group", "aria-label": who }).class("space-y-3 border-t border-border/60 pt-4").children(
      h.h3.class("text-base font-semibold").children(who),
      h.div.class("grid gap-4 sm:grid-cols-2").children(
        choose({
          of: who,
          label: "Provider",
          value: set.instanceId ?? "",
          inherited: `The factory's own (${providerName(providers, inherited.instanceId)})`,
          choices: providers.map(({ providerId }) => ({ value: providerId, label: providerName(providers, providerId) })),
          onChange: (id) => change(chooseInstance(set, id)),
        }),
        models === null
          ? LabelledField(
              h,
              { label: "Model", key: `${who} Model`, hint: "No worker has listed the models of this provider yet, so any name can be typed." },
              Input(h, { props: { value: set.model ?? "" }, onUpdate: ({ value }) => change(chooseModel(set, value.trim())) }).attr("placeholder", form.inheritedModel),
            )
          : choose({
              of: who,
              label: "Model",
              value: set.model ?? "",
              inherited: `The factory's own (${form.inheritedModel})`,
              choices: models.map(({ id, label }) => ({ value: id, label: label === id ? id : `${label} (${id})` })),
              onChange: (id) => change(chooseModel(set, id)),
            }),
        form.levels.length > 0 || set.reasoning !== undefined
          ? choose({
              of: who,
              label: "Reasoning",
              value: set.reasoning ?? "",
              inherited: inherited.reasoning === undefined ? "The model's own" : `The factory's own (${inherited.reasoning})`,
              choices: form.levels.map((level) => ({ value: level, label: level })),
              onChange: (level) => change(chooseReasoning(set, level)),
            })
          : null,
        form.options.map((option) => {
          const [mine, theirs] = [set.options?.[option.id], inherited.options?.[option.id]];
          const choices = option.type === "boolean" ? [{ value: "true", label: "On" }, { value: "false", label: "Off" }] : option.options.map(({ id, label }) => ({ value: id, label }));
          const called = (value: string) => choices.find((choice) => choice.value === value)?.label ?? value;
          return choose({
            of: who,
            label: option.label,
            value: mine === undefined ? "" : String(mine),
            inherited: theirs === undefined ? "The model's own" : `The factory's own (${called(String(theirs))})`,
            choices,
            onChange: (value) => change(chooseOption(set, option, value)),
          });
        }),
      ),
    );
  };

  return FormDialog(
    h,
    {
      title: "Try other agents",
      text: `A new arm of ${opts.factory}, like ${arm.slug} but for what you choose here. ${arm.status === "candidate" ? "It is a candidate as well, which no run uses until it is activated." : "New runs can get it from then on."} What ${arm.slug} has earned so far stays its own.`,
      class: "max-w-2xl",
      onClose: opts.onClose,
      onSubmit: opts.onSave,
      send: opts.saving ? "Saving..." : "Save as new arm",
      canSend: !isTaken && opts.slug.trim() !== "",
      busy: opts.saving,
      refusal: opts.refusal && `It was not saved. ${opts.refusal}`,
    },
    h.div.class("space-y-5").children(
      LabelledField(
        h,
        { label: "Name of the new arm", wrong: isTaken ? `Another arm of ${opts.factory} has this name` : undefined },
        Input(h, { props: { value: opts.slug }, onUpdate: ({ value }) => opts.onSlug(value) }),
      ),
      (opts.agents.length > 0 ? opts.agents : [undefined]).map(section),
    ),
  );
};
