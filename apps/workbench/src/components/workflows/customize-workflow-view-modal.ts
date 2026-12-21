import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { FormModal } from "@wb/components/ui/form-modal";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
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
  { id: "compact", label: "Compact" },
  { id: "timeline", label: "Timeline" },
  { id: "history", label: "Event History" },
  { id: "dag", label: "DAG Graph" },
];

const TOGGLE_SECTIONS: ReadonlyArray<{ readonly id: WorkflowViewSectionId; readonly label: string }> = [
  { id: "input_results", label: "Input and Results" },
  { id: "relationships", label: "Relationships & Sub-Workflows" },
  { id: "pending_activities", label: "Pending Activities" },
  { id: "custom_panels", label: "Custom Panels" },
  { id: "history_tabs", label: "History & DAG Tabs" },
];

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

const isJsonArray = (value: Schema.JsonArray | Schema.JsonObject): value is Schema.JsonArray => Array.isArray(value);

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
    readonly onChangeDefaultTab: (tab: WorkflowViewTabId) => Msg;
    readonly onToggleTab: (tab: WorkflowViewTabId) => Msg;
    readonly onToggleSection: (sectionId: WorkflowViewSectionId) => Msg;
    readonly onToggleAction: (action: keyof WorkflowDetailViewConfig["actions"]) => Msg;
    readonly onMetaFieldsInput: (value: string) => Msg;
    readonly onReset: Msg;
    readonly onSave: Msg;
  },
) => {
  const cfg = opts.state.draft ?? opts.currentConfig;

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
            opts.onChangeDefaultTab(
              value === "timeline" || value === "history" || value === "dag" ? value : "compact",
            ),
        }).children(
          ALL_TABS.map((t) => NativeSelectOption(h).key(t.id).attr("value", t.id).children(t.label)),
        ),
      ),

      h.div.class("space-y-1.5").children(
        h.div.class("text-[11px] font-medium text-muted-foreground").children("Visible Tabs"),
        h.div.class("grid grid-cols-2 gap-2").children(
          ALL_TABS.map((t) => {
            const checked = cfg.visibleTabs.includes(t.id);
            return h.label
              .key(t.id)
              .class("flex items-center gap-2 rounded-md border border-border/60 bg-zinc-900/70 px-2.5 py-1.5 text-xs cursor-pointer")
              .children(
                h.input
                  .attrs({ type: "checkbox" })
                  .prop("checked", checked)
                  .class("accent-sky-500")
                  .on("change", () => opts.onToggleTab(t.id)),
                h.span.children(t.label),
              );
          }),
        ),
      ),

      h.div.class("space-y-1.5").children(
        h.div.class("text-[11px] font-medium text-muted-foreground").children("Visible Sections"),
        h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-2").children(
          TOGGLE_SECTIONS.map((sec) => {
            const found = cfg.sections.find((s) => s.id === sec.id);
            const checked = found ? found.enabled : true;
            return h.label
              .key(sec.id)
              .class("flex items-center gap-2 rounded-md border border-border/60 bg-zinc-900/70 px-2.5 py-1.5 text-xs cursor-pointer")
              .children(
                h.input
                  .attrs({ type: "checkbox" })
                  .prop("checked", checked)
                  .class("accent-sky-500")
                  .on("change", () => opts.onToggleSection(sec.id)),
                h.span.children(sec.label),
              );
          }),
        ),
      ),

      h.div.class("space-y-1.5").children(
        h.div.class("text-[11px] font-medium text-muted-foreground").children("Header & Stage Actions"),
        h.div.class("grid grid-cols-2 sm:grid-cols-3 gap-2").children(
          (
            [
              ["sendSignal", "Send Signal"],
              ["agentThread", "Agent Thread"],
              ["annotate", "Annotate"],
              ["spawnSubWorkflow", "Spawn Sub-WF"],
              ["resumeFromStage", "Resume Stage"],
            ] as const
          ).map(([key, label]) =>
            h.label
              .key(key)
              .class("flex items-center gap-2 rounded-md border border-border/60 bg-zinc-900/70 px-2.5 py-1.5 text-xs cursor-pointer")
              .children(
                h.input
                  .attrs({ type: "checkbox" })
                  .prop("checked", cfg.actions[key])
                  .class("accent-sky-500")
                  .on("change", () => opts.onToggleAction(key)),
                h.span.children(label),
              ),
          ),
        ),
      ),

      h.div.class("space-y-1").children(
        h.label.class("text-[11px] font-medium text-muted-foreground").children(
          "Custom Summary Metadata Fields (one Label=manifest.dot.path per line)",
        ),
        Textarea(h, {
          class: "min-h-[72px] font-mono text-xs bg-zinc-900",
          props: { value: opts.state.metaFieldsText },
          onUpdate: ({ value }) => opts.onMetaFieldsInput(value),
        }).attr("placeholder", "Topic=payload.topic\nProvider=payload.provider"),
      ),
    ),
    footer: h.div.class("w-full flex items-center justify-between gap-2").children(
      Button(h, { variant: "ghost", size: "sm" })
        .disabled(opts.state.saving)
        .on("click", () => opts.onReset)
        .children("Reset Default"),
      h.div.class("flex items-center gap-2").children(
        Button(h, { variant: "outline", size: "sm" })
          .on("click", () => opts.onClose)
          .children("Cancel"),
        Button(h, { size: "sm" })
          .disabled(opts.state.saving)
          .on("click", () => opts.onSave)
          .children(opts.state.saving ? "Saving..." : "Save View"),
      ),
    ),
  });
};
