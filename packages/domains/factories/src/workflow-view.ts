import { Schema } from "effect";

export const WorkflowViewTabIdSchema = Schema.Literals(["compact", "timeline", "history", "dag"]);
export type WorkflowViewTabId = typeof WorkflowViewTabIdSchema.Type;

export const WorkflowViewSectionIdSchema = Schema.Literals([
  "summary",
  "input_results",
  "relationships",
  "pending_activities",
  "custom_panels",
  "history_tabs",
]);
export type WorkflowViewSectionId = typeof WorkflowViewSectionIdSchema.Type;

export const WorkflowViewSectionConfigSchema = Schema.Struct({
  id: WorkflowViewSectionIdSchema,
  enabled: Schema.Boolean,
  defaultExpanded: Schema.Boolean,
});

export const WorkflowCustomMetadataFieldSchema = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  jsonPath: Schema.String,
});

export const WorkflowCustomPanelSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  source: Schema.Literals(["manifest", "enrichment", "metrics"]),
  jsonPath: Schema.optional(Schema.String),
  kind: Schema.Literals(["kv", "json"]),
});

export const WorkflowDetailViewConfigSchema = Schema.Struct({
  factoryId: Schema.optional(Schema.String),
  defaultTab: WorkflowViewTabIdSchema,
  visibleTabs: Schema.Array(WorkflowViewTabIdSchema),
  sections: Schema.Array(WorkflowViewSectionConfigSchema),
  actions: Schema.Struct({
    sendSignal: Schema.Boolean,
    agentThread: Schema.Boolean,
    annotate: Schema.Boolean,
    spawnSubWorkflow: Schema.Boolean,
    resumeFromStage: Schema.Boolean,
  }),
  customMetadataFields: Schema.Array(WorkflowCustomMetadataFieldSchema),
  customPanels: Schema.Array(WorkflowCustomPanelSchema),
}).annotate({ identifier: "WorkflowView" });
export type WorkflowDetailViewConfig = typeof WorkflowDetailViewConfigSchema.Type;

export const defaultWorkflowDetailViewConfig = (factoryId: string): WorkflowDetailViewConfig => ({
  factoryId,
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
});
