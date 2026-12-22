import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { FormModal } from "@wb/components/ui/form-modal";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Textarea } from "@wb/components/ui/textarea";
import {
  WorkflowDetailViewConfigSchema,
  type WorkflowDetailViewConfig,
  type WorkflowViewSectionId,
  type WorkflowViewTabId,
} from "@wb/domain/types";
import { parseJsonSafe } from "@wb/lib/format";
import { Settings2Icon } from "@wb/lib/icons";

export const DEFAULT_WORKFLOW_VIEW: WorkflowDetailViewConfig = {
  defaultTab: "compact",
  visibleTabs: ["compact", "timeline", "history", "dag"],
  sections: [
    { id: "summary", enabled: true, defaultExpanded: true },
    { id: "input_results", enabled: true, defaultExpanded: false },
    { id: "relationships", enabled: true, defaultExpanded: true },
    { id: "pending_activities", enabled: true, defaultExpanded: true },
    { id: "custom_panels", enabled: true, defaultExpanded: true },
    { id: "history_tabs", enabled: true, defaultExpanded: true },
  ],
  actions: {
    sendSignal: true,
    agentThread: true,
    annotate: true,
    spawnSubWorkflow: true,
    resumeFromStage: true,
  },
  customMetadataFields: [],
  customPanels: [],
};

const ALL_TABS: ReadonlyArray<{ readonly id: WorkflowViewTabId; readonly label: string }> = [
  { id: "compact", label: "Entries" },
  { id: "timeline", label: "Timeline" },
  { id: "history", label: "Event History" },
  { id: "dag", label: "Graph" },
];

const TOGGLE_SECTIONS: ReadonlyArray<{ readonly id: WorkflowViewSectionId; readonly label: string }> = [
  { id: "input_results", label: "Input and Results" },
  { id: "relationships", label: "Parent & Child Runs" },
  { id: "custom_panels", label: "Custom Panels" },
  { id: "history_tabs", label: "History & Graph Tabs" },
];

const HEADER_ACTIONS = [
  { id: "sendSignal", label: "Send Signal" },
  { id: "agentThread", label: "Agent Thread" },
  { id: "annotate", label: "Annotate" },
] as const;

/** A section that a view says nothing of is shown. */
export const isSectionShown = ({ sections }: WorkflowDetailViewConfig, sectionId: WorkflowViewSectionId): boolean =>
  sections.find(({ id }) => id === sectionId)?.enabled ?? true;

const withSectionToggled = (view: WorkflowDetailViewConfig, sectionId: WorkflowViewSectionId): WorkflowDetailViewConfig => ({
  ...view,
  sections: view.sections.some(({ id }) => id === sectionId)
    ? view.sections.map((section) => (section.id === sectionId ? { ...section, enabled: !section.enabled } : section))
    : [...view.sections, { id: sectionId, enabled: false, defaultExpanded: true }],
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
    .map((line, i) => {
      const idx = line.indexOf("=");
      const label = line.slice(0, idx).trim();
      const jsonPath = line.slice(idx + 1).trim();
      return { key: `meta_${i}_${label.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`, label, jsonPath };
    })
    .filter((f) => f.label.length > 0 && f.jsonPath.length > 0);

const isJsonArray = Schema.is(Schema.Array(Schema.Json));

export const resolveDotPathFromJson = (jsonText: string, dotPath: string): string | null => {
  let cur: Schema.Json | undefined = parseJsonSafe(Schema.Json, jsonText || "{}", null);
  for (const seg of dotPath.split(".").filter(Boolean)) {
    if (cur === null || cur === undefined || typeof cur !== "object") return null;
    cur = isJsonArray(cur) ? cur[Number(seg)] : cur[seg];
  }
  if (cur === null || cur === undefined) return null;
  return typeof cur === "object" ? JSON.stringify(cur) : String(cur);
};

export const CustomizeViewModalStateSchema = Schema.Struct({
  open: Schema.Boolean,
  draft: Schema.NullOr(WorkflowDetailViewConfigSchema),
  metaFieldsText: Schema.String,
  saving: Schema.Boolean,
});
export type CustomizeViewModalState = typeof CustomizeViewModalStateSchema.Type;

export const initialCustomizeViewState: CustomizeViewModalState = {
  open: false,
  draft: null,
  metaFieldsText: "",
  saving: false,
};

export const CustomizeWorkflowViewModal = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly factoryId: string;
    readonly state: CustomizeViewModalState;
    readonly currentConfig: WorkflowDetailViewConfig;
    readonly onClose: Msg;
    readonly onChange: (state: CustomizeViewModalState) => Msg;
    readonly onReset: Msg;
    readonly onSave: Msg;
  },
) => {
  const cfg = opts.state.draft ?? opts.currentConfig;
  const redraft = (draft: WorkflowDetailViewConfig) => opts.onChange({ ...opts.state, draft });
  const checkbox = (id: string, label: string, checked: boolean, toggledTo: WorkflowDetailViewConfig) =>
    h.label
      .key(id)
      .class("flex items-center gap-2 rounded-md border border-border/60 bg-zinc-900/70 px-2.5 py-1.5 text-xs cursor-pointer")
      .children(
        h.input.attrs({ type: "checkbox" }).prop("checked", checked).class("accent-sky-500").on("change", () => redraft(toggledTo)),
        h.span.children(label),
      );

  return FormModal(h, {
    open: opts.state.open,
    title: "Customize Workflow Detail View",
    subtitle: `Headless layout · PUT /v1/factories/${opts.factoryId}/workflow-view`,
    icon: Settings2Icon,
    dataTestId: "data-customize-wf-view-modal",
    maxWidthClass: "max-w-xl",
    onClose: opts.onClose,
    body: h.div.class("space-y-4").children(
      h.p.class("text-xs text-muted-foreground leading-relaxed").children(
        "Persisted per factory in SQLite and exposed headlessly via REST API. Any consumer or vertical plugin can override the default view.",
      ),

      h.div.class("space-y-1.5").children(
        h.label.class("text-[11px] font-medium text-muted-foreground").children("Default Tab"),
        NativeSelect(h, {
          size: "sm",
          class: "h-8 w-full text-xs font-mono bg-zinc-900",
          value: cfg.defaultTab,
          onChange: ({ value }) =>
            redraft(withDefaultTab(cfg, ALL_TABS.find(({ id }) => id === value)?.id ?? "compact")),
        }).children(
          nativeSelectOptions(h, ALL_TABS.map(({ id, label }) => ({ value: id, label }))),
        ),
      ),

      h.div.class("space-y-1.5").children(
        h.div.class("text-[11px] font-medium text-muted-foreground").children("Visible Tabs"),
        h.div.class("grid grid-cols-2 gap-2").children(
          ALL_TABS.map(({ id, label }) => checkbox(id, label, cfg.visibleTabs.includes(id), withTabToggled(cfg, id))),
        ),
      ),

      h.div.class("space-y-1.5").children(
        h.div.class("text-[11px] font-medium text-muted-foreground").children("Visible Sections"),
        h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-2").children(
          TOGGLE_SECTIONS.map(({ id, label }) => checkbox(id, label, isSectionShown(cfg, id), withSectionToggled(cfg, id))),
        ),
      ),

      h.div.class("space-y-1.5").children(
        h.div.class("text-[11px] font-medium text-muted-foreground").children("Header Actions"),
        h.div.class("grid grid-cols-2 sm:grid-cols-3 gap-2").children(
          HEADER_ACTIONS.map(({ id, label }) => checkbox(id, label, cfg.actions[id], { ...cfg, actions: { ...cfg.actions, [id]: !cfg.actions[id] } })),
        ),
      ),

      h.div.class("space-y-1").children(
        h.label.class("text-[11px] font-medium text-muted-foreground").children(
          "Custom Summary Metadata Fields (one Label=manifest.dot.path per line)",
        ),
        Textarea(h, {
          class: "min-h-[72px] font-mono text-xs bg-zinc-900",
          props: { value: opts.state.metaFieldsText },
          onUpdate: ({ value }) => opts.onChange({ ...opts.state, metaFieldsText: value }),
        }).attr("placeholder", "Topic=payload.topic\nProvider=payload.provider"),
      ),
    ),
    footer: h.div.class("w-full flex items-center justify-between gap-2").children(
      Button(h, { variant: "ghost", size: "sm", props: { disabled: opts.state.saving } })
        .on("click", () => opts.onReset)
        .children("Reset Default"),
      h.div.class("flex items-center gap-2").children(
        Button(h, { variant: "outline", size: "sm" })
          .on("click", () => opts.onClose)
          .children("Cancel"),
        Button(h, { size: "sm", props: { disabled: opts.state.saving } })
          .on("click", () => opts.onSave)
          .children(opts.state.saving ? "Saving..." : "Save View"),
      ),
    ),
  });
};
