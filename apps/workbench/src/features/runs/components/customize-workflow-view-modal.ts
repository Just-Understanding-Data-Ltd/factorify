import {
  type WorkflowDetailViewConfig,
  WorkflowDetailViewConfigSchema,
  type WorkflowViewSectionId,
  type WorkflowViewTabId,
} from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { FormDialog } from "@wb/components/ui/dialog";
import { CheckField, fieldLabelClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Textarea } from "@wb/components/ui/textarea";
import { Busy } from "@wb/lib/field-schemas";

const ALL_TABS: ReadonlyArray<{ readonly id: WorkflowViewTabId; readonly label: string }> = [
  { id: "compact", label: "Entries" },
  { id: "timeline", label: "Timeline" },
  { id: "history", label: "Events" },
];

const TOGGLE_SECTIONS: ReadonlyArray<{ readonly id: WorkflowViewSectionId; readonly label: string }> = [
  { id: "input_results", label: "Input and result" },
  { id: "relationships", label: "Child runs" },
];

const HEADER_ACTIONS = [
  { id: "sendSignal", label: "Send a signal" },
  { id: "agentThread", label: "Agent conversations" },
  { id: "annotate", label: "Review" },
] as const;

/** A section that a view says nothing of is shown. */
export const isSectionShown = ({ sections }: WorkflowDetailViewConfig, sectionId: WorkflowViewSectionId): boolean =>
  sections.find(({ id }) => id === sectionId)?.enabled ?? true;

const withSectionToggled = (view: WorkflowDetailViewConfig, sectionId: WorkflowViewSectionId): WorkflowDetailViewConfig => ({
  ...view,
  sections: view.sections.some(({ id }) => id === sectionId)
    ? view.sections.map((section) => (section.id === sectionId ? { ...section, enabled: !section.enabled } : section))
    : [...view.sections, { id: sectionId, enabled: false }],
});

const withDefaultTab = (view: WorkflowDetailViewConfig, tab: WorkflowViewTabId): WorkflowDetailViewConfig => ({
  ...view,
  defaultTab: tab,
  visibleTabs: view.visibleTabs.includes(tab) ? view.visibleTabs : [...view.visibleTabs, tab],
});

/** The last tab stays, and a view that no longer has its default tab opens at its first. */
const withTabToggled = (view: WorkflowDetailViewConfig, tab: WorkflowViewTabId): WorkflowDetailViewConfig => {
  const others = view.visibleTabs.filter((id) => id !== tab);
  const visibleTabs = others.length === view.visibleTabs.length ? [...others, tab] : others.length > 0 ? others : view.visibleTabs;
  return { ...view, visibleTabs, defaultTab: visibleTabs.includes(view.defaultTab) ? view.defaultTab : (visibleTabs[0] ?? view.defaultTab) };
};

export const formatMetaFieldsDraft = (
  fields: WorkflowDetailViewConfig["customMetadataFields"],
): string => fields.map((f) => `${f.label}=${f.jsonPath}`).join("\n");

export const parseMetaFieldsDraft = (
  raw: string,
): WorkflowDetailViewConfig["customMetadataFields"] =>
  raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes("="))
    .map((line) => {
      const idx = line.indexOf("=");
      return { label: line.slice(0, idx).trim(), jsonPath: line.slice(idx + 1).trim() };
    })
    .filter((f) => f.label.length > 0 && f.jsonPath.length > 0);

export const CustomizeViewModalStateSchema = Schema.Struct({
  open: Schema.Boolean,
  draft: Schema.NullOr(WorkflowDetailViewConfigSchema),
  metaFieldsText: Schema.String,
  saving: Busy,
  /** Why it was not saved, until something is changed. */
  error: Schema.NullOr(Schema.String),
});
export type CustomizeViewModalState = typeof CustomizeViewModalStateSchema.Type;

export const initialCustomizeViewState: CustomizeViewModalState = {
  open: false,
  draft: null,
  metaFieldsText: "",
  saving: false,
  error: null,
};

/** What the page of a run shows. It is set for a whole factory, so that all its runs look the same to everyone. */
export const CustomizeWorkflowViewModal = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly factoryName: string;
    readonly state: CustomizeViewModalState;
    readonly currentConfig: WorkflowDetailViewConfig;
    readonly onClose: Msg;
    readonly onChange: (state: CustomizeViewModalState) => Msg;
    readonly onReset: Msg;
    readonly onSave: Msg;
  },
) => {
  if (!opts.state.open) return null;
  const { error, saving } = opts.state;
  const cfg = opts.state.draft ?? opts.currentConfig;
  const redraft = (draft: WorkflowDetailViewConfig) => opts.onChange({ ...opts.state, draft, error: null });
  const checkbox = (id: string, label: string, checked: boolean, toggledTo: WorkflowDetailViewConfig) =>
    CheckField(h, { label, checked, onToggle: redraft(toggledTo) }).key(id);
  const choices = (name: string, boxes: ReadonlyArray<ReturnType<typeof checkbox>>) =>
    h.div.attrs({ role: "group", "aria-label": name }).class("space-y-1.5").children(
      h.div.class(fieldLabelClass).children(name),
      h.div.class("flex flex-wrap gap-x-5 gap-y-2").children(boxes),
    );

  return FormDialog(
    h,
    {
      title: "What this page shows",
      text: `This counts for every run of "${opts.factoryName}", and for everyone who opens one.`,
      onClose: opts.onClose,
      onSubmit: opts.onSave,
      send: saving ? "Saving..." : "Save",
      canSend: true,
      busy: saving,
      refusal: error && `It was not saved. ${error}`,
      reset: { label: "Back to the default", onReset: opts.onReset },
    },
    h.div.class("space-y-5").children(
      LabelledField(
        h,
        { label: "Tab to open first" },
        NativeSelect(h, {
          class: "w-full",
          value: cfg.defaultTab,
          onChange: ({ value }) => redraft(withDefaultTab(cfg, ALL_TABS.find(({ id }) => id === value)?.id ?? "compact")),
        }).children(nativeSelectOptions(h, ALL_TABS.map(({ id, label }) => ({ value: id, label })))),
      ),
      choices("Tabs", ALL_TABS.map(({ id, label }) => checkbox(id, label, cfg.visibleTabs.includes(id), withTabToggled(cfg, id)))),
      choices("Above the tabs", TOGGLE_SECTIONS.map(({ id, label }) => checkbox(id, label, isSectionShown(cfg, id), withSectionToggled(cfg, id)))),
      choices("Buttons", HEADER_ACTIONS.map(({ id, label }) => checkbox(id, label, cfg.actions[id], { ...cfg, actions: { ...cfg.actions, [id]: !cfg.actions[id] } }))),
      LabelledField(
        h,
        {
          label: "More to show at the top, from the input",
          hint: ["One on each line: what to call it, an equals sign, and where it is in the input, such as ", h.code.class("font-mono text-foreground").children("Topic=payload.topic")],
        },
        Textarea(h, {
          class: "min-h-20 font-mono",
          props: { value: opts.state.metaFieldsText },
          onUpdate: ({ value }) => opts.onChange({ ...opts.state, metaFieldsText: value, error: null }),
        }),
      ),
    ),
  );
};
