/** What a provider works with: its default model, its folder or address, and the models that it has. */
import { infoForProtocol, settingsForProtocol } from "@factorify/provider-registry/catalog";
import type { Html } from "effect/ui/html";
import { SettingsRow, SettingsSection } from "@wb/components/shared/settings-section";
import { FromNow } from "@wb/components/shared/when";
import { Button } from "@wb/components/ui/button";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Switch } from "@wb/components/ui/switch";
import { type Panel, PanelMessage } from "@wb/features/providers/panel";
import type { ProviderDraft } from "@wb/features/providers/provider-form";

/** What stands in place of a model where the agent chooses one itself. */
const AGENT_CHOOSES = "auto";
/** The choice that leads to a field for the name of a model. */
const ANOTHER = "another model";
/** So many models are shown before a person asks for all of them. */
const SHOWN_AT_FIRST = 6;

/** As wide as every other control beside its text, and the whole row below it. */
export const CONTROL = "w-full @min-[32rem]/settings-row:w-60";

const TextControl = (
  h: Html.H<PanelMessage>,
  { label, value, placeholder, onEnter, change }: { readonly label: string; readonly value: string; readonly placeholder: string; readonly onEnter: PanelMessage; readonly change: (value: string) => ProviderDraft },
) =>
  Input(h, { class: CONTROL, props: { value }, onUpdate: (typed) => PanelMessage.Changed({ change: change(typed.value) }) })
    .attrs({ "aria-label": label, placeholder, autocomplete: "off", spellcheck: "false" })
    .on("keydown", ({ key }) => (key === "Enter" ? onEnter : undefined));

const DefaultModel = (h: Html.H<PanelMessage>, { provider, model, form }: Panel, onEnter: PanelMessage) => {
  const own = infoForProtocol(provider.protocol)?.defaultModel ?? "";
  const offered = provider.offered?.models ?? [];
  const chosen = form.defaultModel || own;
  const known = offered.some(({ id }) => id === chosen);
  const typed = (label: string, placeholder: string) =>
    TextControl(h, { label, value: form.defaultModel === AGENT_CHOOSES ? "" : form.defaultModel, placeholder, onEnter, change: (defaultModel) => ({ defaultModel }) });
  const inWords = chosen === AGENT_CHOOSES ? "Let the agent choose" : chosen;
  const picked = NativeSelect(h, { class: CONTROL, value: model.typesModel ? ANOTHER : chosen, onChange: ({ value }) => PanelMessage.ModelPicked({ model: value === ANOTHER ? null : value }) })
    .attr("aria-label", "Default model")
    .children(
      nativeSelectOptions(h, [
        ...(known || chosen === "" ? [] : [{ value: chosen, label: inWords }]),
        ...offered.map(({ id, label }) => ({ value: id, label })),
        { value: ANOTHER, label: "Another model…" },
      ]),
    );
  return SettingsRow(
    h,
    { title: "Default model", text: "For a step that does not name a model itself.", control: offered.length === 0 ? typed("Default model", inWords || "Name of a model") : picked },
    offered.length > 0 && model.typesModel ? h.div.class("flex @min-[32rem]/settings-row:justify-end").children(typed("Name of the model", "Name of a model")) : null,
  );
};

export const BaseUrl = (h: Html.H<PanelMessage>, { provider, form }: Panel, onEnter: PanelMessage) =>
  SettingsRow(h, {
    title: "Base URL",
    text: settingsForProtocol(provider.protocol).takesSignIn ? "Only for a gateway or a service other than the agent's own." : "The address of the service.",
    control: TextControl(h, { label: "Base URL", value: form.baseUrl, placeholder: "https://openrouter.ai/api/v1", onEnter, change: (baseUrl) => ({ baseUrl }) }),
  });

/** Only for one that has limits, or was given a reserve. */
const Reserve = (h: Html.H<PanelMessage>, { provider, model, form }: Panel, onEnter: PanelMessage) => {
  const { reserve, remaining } = provider;
  if (reserve === undefined || !(reserve.isOwn || reserve.stops || (remaining && remaining.limits.length > 0))) return [];
  const counts = reserve.isKept ? "" : " It counts once pacing is turned on, on the Bandits page.";
  const floor = SettingsRow(h, {
    title: "Reserve",
    text: `The percentage of each limit that is kept back. From there on, agents with fallbacks hand over to one of them. Left empty, it is the one for every provider.${counts}`,
    control: TextControl(h, { label: "Reserve in percent", value: form.reserve, placeholder: reserve.isOwn ? "As for every provider" : String(reserve.floorPct), onEnter, change: (typed) => ({ reserve: typed }) }),
  });
  const stop = SettingsRow(h, {
    title: "Stop at the reserve",
    text: form.stopsAtReserve ? "Once only the reserve is left, nobody asks it. A step that has no fallback with room waits." : "A step that has no fallback with room still uses the reserve.",
    control: Switch(h, { label: "Stop at the reserve", checked: form.stopsAtReserve, disabled: model.isBusy, onToggle: ({ checked }) => PanelMessage.Changed({ change: { stopsAtReserve: checked } }) }),
    isSmall: true,
  });
  return [floor, stop];
};

export const SettingsOfProvider = (h: Html.H<PanelMessage>, panel: Panel, onEnter: PanelMessage) => {
  const { provider, model, form } = panel;
  const { settingsFolder, takesSignIn } = settingsForProtocol(provider.protocol);
  const usesKey = form.authMode === "api_key";
  const agent = infoForProtocol(provider.protocol);
  return SettingsSection(
    h,
    { title: "Settings" },
    SettingsRow(h, {
      title: `Use ${provider.displayName}`,
      text: provider.enabled ? "Factories may run it. Turned off, it only keeps its settings." : "No factory can run it until you turn it on.",
      control: Switch(h, { label: `Use ${provider.displayName}`, checked: provider.enabled, disabled: model.isBusy, onToggle: ({ checked }) => PanelMessage.Toggled({ enabled: checked }) }),
      isSmall: true,
    }),
    DefaultModel(h, panel, onEnter),
    ...Reserve(h, panel, onEnter),
    // One that was saved earlier is shown everywhere, or nobody could take it out.
    (settingsFolder !== undefined && !usesKey) || provider.homePath !== null
      ? SettingsRow(h, {
          title: "Settings folder",
          text: `Where ${agent?.displayName ?? "the agent"} keeps its account on the worker's machine. A second account needs a folder of its own.`,
          control: TextControl(h, { label: "Settings folder", value: form.homePath, placeholder: settingsFolder ?? "", onEnter, change: (homePath) => ({ homePath }) }),
        })
      : null,
    takesSignIn && ((agent?.takesBaseUrl && usesKey) || provider.baseUrl !== null) ? BaseUrl(h, panel, onEnter) : null,
  );
};

export const Models = (h: Html.H<PanelMessage>, { provider, machines, model, now }: Panel) => {
  const { offered } = provider;
  const models = offered?.models ?? [];
  const shown = model.showsAllModels ? models : models.slice(0, SHOWN_AT_FIRST);
  const by = machines.find(({ workerId }) => workerId === offered?.workerId)?.name;
  const isService = !settingsForProtocol(provider.protocol).takesSignIn;
  const none = offered
    ? `${isService ? "This service" : "This agent"} does not say which models it has.`
    : `None are known yet. A worker lists them once ${isService ? "it can reach the service" : "the agent is installed and signed in"}.`;
  return SettingsSection(
    h,
    {
      title: models.length === 0 ? "Models" : ["Models", h.span.class("font-normal text-muted-foreground tabular-nums").children(String(models.length))],
      action: offered && models.length > 0 ? h.span.class("text-xs text-muted-foreground").children(by === undefined ? "Listed " : `Listed by ${by} `, FromNow(h, offered.reportedAt, now)) : null,
    },
    models.length === 0
      ? h.p.class("px-3 py-3 text-sm text-muted-foreground sm:px-4").children(none)
      : h.ul.class("px-3 py-2 sm:px-4").children(
          shown.map(({ id, label, isDefault }) =>
            h.li
              .key(id)
              .attr("aria-label", id)
              .class("flex min-h-7 items-center justify-between gap-4 py-1 text-xs [overflow-wrap:anywhere]")
              .children(
                h.span.class("min-w-0 text-foreground").children(label, isDefault ? h.span.class("ml-2 text-muted-foreground").children("the agent's own default") : null),
                label === id ? null : h.span.class("max-w-[45%] shrink-0 text-right font-mono text-[11px] text-muted-foreground").children(id),
              ),
          ),
        ),
    models.length > shown.length
      ? h.div.class("px-px py-1 sm:px-[5px]").children(Button(h, { variant: "ghost", size: "sm" }).on("click", PanelMessage.AllModelsAsked()).children(`Show all ${models.length}`))
      : null,
  );
};
