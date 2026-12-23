import { Schema, SchemaTransformation } from "effect";

export const WorkflowViewTabIdSchema = Schema.Literals(["compact", "timeline", "history"]);
export type WorkflowViewTabId = typeof WorkflowViewTabIdSchema.Type;

/** The graph had a tab of its own, `dag`, and now stands above the entries: a layout that still names it means those. */
const NamedTabSchema = Schema.Literals(["compact", "timeline", "history", "dag"])
  .annotate({ description: "dag, the graph's tab in an older version, is read as compact." })
  .pipe(
    Schema.decodeTo(
      WorkflowViewTabIdSchema,
      SchemaTransformation.transform({ decode: (tab): WorkflowViewTabId => (tab === "dag" ? "compact" : tab), encode: (tab) => tab }),
    ),
  );

/** Each tab once, also where a layout showed both the entries and the graph. */
const NamedTabsSchema = Schema.Array(NamedTabSchema).pipe(
  Schema.decodeTo(
    Schema.Array(WorkflowViewTabIdSchema),
    SchemaTransformation.transform({ decode: (tabs): ReadonlyArray<WorkflowViewTabId> => [...new Set(tabs)], encode: (tabs) => tabs }),
  ),
);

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
  defaultTab: NamedTabSchema,
  visibleTabs: NamedTabsSchema,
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
  visibleTabs: ["compact", "timeline", "history"],
  sections: [
    { id: "input_results", enabled: true },
    { id: "relationships", enabled: true },
  ],
  actions: { sendSignal: true, agentThread: true, annotate: true },
  customMetadataFields: [],
});
