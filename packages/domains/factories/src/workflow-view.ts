import { Schema, SchemaTransformation } from "effect";

export const WorkflowViewTabIdSchema = Schema.Literals(["compact", "timeline", "history", "dag"]);
export type WorkflowViewTabId = typeof WorkflowViewTabIdSchema.Type;

const WorkflowViewSectionSchema = Schema.Struct({ id: Schema.Literals(["input_results", "relationships"]), enabled: Schema.Boolean });
type WorkflowViewSection = typeof WorkflowViewSectionSchema.Type;
export type WorkflowViewSectionId = WorkflowViewSection["id"];

/** A layout that an older version stored, or an older command line sends, may name sections that are gone. */
const WorkflowViewSectionsSchema = Schema.Array(
  Schema.Struct({ id: Schema.String.annotate({ description: "input_results or relationships. Any other is left out." }), enabled: Schema.Boolean }),
).pipe(
  Schema.decodeTo(
    Schema.Array(WorkflowViewSectionSchema),
    SchemaTransformation.transform({
      decode: (sections): ReadonlyArray<WorkflowViewSection> => sections.filter(Schema.is(WorkflowViewSectionSchema)),
      encode: (sections) => sections,
    }),
  ),
);

export const WorkflowDetailViewConfigSchema = Schema.Struct({
  factoryId: Schema.optional(Schema.String),
  defaultTab: WorkflowViewTabIdSchema,
  visibleTabs: Schema.Array(WorkflowViewTabIdSchema),
  sections: WorkflowViewSectionsSchema,
  actions: Schema.Struct({
    sendSignal: Schema.Boolean,
    agentThread: Schema.Boolean,
    annotate: Schema.Boolean,
  }),
  customMetadataFields: Schema.Array(Schema.Struct({ label: Schema.String, jsonPath: Schema.String })),
}).annotate({ identifier: "WorkflowView" });
export type WorkflowDetailViewConfig = typeof WorkflowDetailViewConfigSchema.Type;

export const defaultWorkflowDetailViewConfig = (factoryId: string): WorkflowDetailViewConfig => ({
  factoryId,
  defaultTab: "compact",
  visibleTabs: ["compact", "timeline", "history", "dag"],
  sections: [
    { id: "input_results", enabled: true },
    { id: "relationships", enabled: true },
  ],
  actions: { sendSignal: true, agentThread: true, annotate: true },
  customMetadataFields: [],
});
