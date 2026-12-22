import type { NamedAgent } from "@tx-agent-kit/sdk/settings";
import type { Schema } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { FormModal } from "@wb/components/ui/form-modal";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import { agentForm, chooseInstance, chooseModel, chooseOption, chooseReasoning, withSettings } from "@wb/domain/arm-agents";
import type { BanditArmRow, ProviderCredentialView } from "@wb/domain/types";
import { BotIcon } from "@wb/lib/icons";

type Choice = { readonly value: string; readonly label: string };

/** Sets each agent of an arm's factory from what the providers offer, and saves the result as a new arm. */
export const ArmAgentsModal = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly arm: BanditArmRow;
    readonly agents: ReadonlyArray<NamedAgent>;
    readonly providers: ReadonlyArray<ProviderCredentialView>;
    readonly slug: string;
    readonly config: Schema.JsonObject;
    readonly saving: boolean;
    readonly onSlug: (slug: string) => Msg;
    readonly onConfig: (config: Schema.JsonObject) => Msg;
    readonly onSave: Msg;
    readonly onClose: Msg;
  },
) => {
  const field = (label: string, control: View.Content<Msg>) =>
    h.div.key(label).class("space-y-1").children(h.span.class("text-[11px] text-muted-foreground").children(label), control);

  const select = (name: string, value: string, inherited: string, choices: ReadonlyArray<Choice>, onChange: (value: string) => Msg) => {
    // A value that is no longer offered stays in view until another is chosen.
    const listed = value === "" || choices.some((choice) => choice.value === value) ? choices : [...choices, { value, label: `${value} (not listed)` }];
    return NativeSelect(h, { size: "sm", class: "w-full text-xs font-mono", value, onChange: (event) => onChange(event.value) })
      .attr("aria-label", name)
      .children(
        [{ value: "", label: inherited }, ...listed].map((choice) => NativeSelectOption(h).key(choice.value).attr("value", choice.value).children(choice.label)),
      );
  };

  const section = (agent: NamedAgent | undefined) => {
    const form = agentForm(opts.config, agent, opts.providers);
    const { set, inherited, models } = form;
    const who = agent?.name ?? "every agent";
    const change = (settings: typeof set) => opts.onConfig(withSettings(opts.config, agent, settings));
    return h.section.key(who).attr("aria-label", `Settings of ${who}`).class("rounded-lg border border-border/60 p-3 space-y-2").children(
      h.h3.class("text-xs font-semibold font-mono").children(who),
      h.div.class("grid grid-cols-1 sm:grid-cols-3 gap-2.5").children(
        field(
          "Instance",
          select(`Instance of ${who}`, set.instanceId ?? "", `As before (${inherited.instanceId})`, opts.providers.map(({ providerId }) => ({ value: providerId, label: providerId })), (id) =>
            change(chooseInstance(set, id)),
          ),
        ),
        field(
          "Model",
          models === null
            ? Input(h, {
                class: "h-7 text-xs font-mono",
                props: { value: set.model ?? "" },
                onUpdate: ({ value }) => change(chooseModel(set, value.trim())),
              }).attrs({ "aria-label": `Model of ${who}`, placeholder: `${form.inheritedModel} (no list of models yet)` })
            : select(`Model of ${who}`, set.model ?? "", `As before (${form.inheritedModel})`, models.map(({ id, label }) => ({ value: id, label: label === id ? id : `${label} (${id})` })), (id) =>
                change(chooseModel(set, id)),
              ),
        ),
        form.levels.length > 0 || set.reasoning !== undefined
          ? field(
              "Reasoning",
              select(
                `Reasoning of ${who}`,
                set.reasoning ?? "",
                `As before (${inherited.reasoning ?? "the model's own"})`,
                form.levels.map((level) => ({ value: level, label: level })),
                (level) => change(chooseReasoning(set, level)),
              ),
            )
          : null,
        form.options.map((option) => {
          const [mine, theirs] = [set.options?.[option.id], inherited.options?.[option.id]];
          const choices = option.type === "boolean" ? [{ value: "true", label: "on" }, { value: "false", label: "off" }] : option.options.map(({ id, label }) => ({ value: id, label }));
          return field(
            option.label,
            select(`${option.label} of ${who}`, mine === undefined ? "" : String(mine), theirs === undefined ? "The model's own" : `As before (${String(theirs)})`, choices, (value) =>
              change(chooseOption(set, option, value)),
            ),
          );
        }),
      ),
    );
  };

  return FormModal(h, {
    open: true,
    title: `Agents of ${opts.arm.slug}`,
    subtitle: opts.arm.factory_id,
    icon: BotIcon,
    dataTestId: "data-arm-agents",
    onClose: opts.onClose,
    body: h.div.class("space-y-3").children(
      h.p.class("text-xs text-muted-foreground").children(
        "An arm's results belong to its settings, so these are saved as a new arm. The old one stays as it is.",
      ),
      field(
        "New arm",
        Input(h, { class: "h-8 w-full text-xs font-mono", props: { value: opts.slug }, onUpdate: ({ value }) => opts.onSlug(value) }).attr("aria-label", "Name of the new arm"),
      ),
      (opts.agents.length > 0 ? opts.agents : [undefined]).map(section),
    ),
    footer: h.div.class("flex items-center gap-2").children(
      Button(h, { variant: "outline", size: "sm" }).on("click", () => opts.onClose).children("Cancel"),
      Button(h, { size: "sm", props: { disabled: opts.saving || opts.slug.trim() === "" } })
        .on("click", () => opts.onSave)
        .children(opts.saving ? "Saving..." : "Save as new arm"),
    ),
  });
};
