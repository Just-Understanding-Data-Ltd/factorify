/** The layout of a factory's annotation screen: its table, filters, viewer panels and verdict buttons. */
import { Schema } from "effect";

export const AnnotationActionButtonSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  hotkey: Schema.String,
  tone: Schema.Literals(["positive", "negative", "warning", "neutral"]),
  workflowDecision: Schema.Literals(["approved", "rejected", "rewind"]),
  rewindToStage: Schema.optional(Schema.String),
});
export type AnnotationActionButton = typeof AnnotationActionButtonSchema.Type;

export const ViewerPanelSchema = Schema.Literals([
  "primary-output",
  "timeline-ast",
  "contact-sheet",
  "rubric-ai-evidence",
  "agent-thread",
  "run-manifest",
  "lagged-metrics",
]);

export const AnnotationViewConfigSchema = Schema.Struct({
  id: Schema.String,
  factoryId: Schema.String,
  presetName: Schema.String,
  tableColumns: Schema.Array(Schema.String),
  defaultFilters: Schema.Struct({
    unannotatedOnly: Schema.Boolean,
    status: Schema.optional(Schema.String),
    onlyDisagreements: Schema.optional(Schema.Boolean),
  }),
  viewerPanels: Schema.Array(ViewerPanelSchema),
  verdictActions: Schema.Array(AnnotationActionButtonSchema),
  visibleCriterionIds: Schema.Array(Schema.String),
  quickTags: Schema.Array(Schema.String),
  autoPlay: Schema.Boolean,
  autoAdvance: Schema.Boolean,
  mobileCompactMode: Schema.Boolean,
});
export type AnnotationViewConfig = typeof AnnotationViewConfigSchema.Type;

export const defaultAnnotationViewConfig = (factoryId: string): AnnotationViewConfig => ({
  id: `view:${factoryId}:default`,
  factoryId,
  presetName: "default",
  tableColumns: ["runId", "factoryId", "status", "stage", "armId", "rubricScore", "humanVerdict"],
  defaultFilters: { unannotatedOnly: true },
  viewerPanels: [
    "primary-output",
    "timeline-ast",
    "contact-sheet",
    "rubric-ai-evidence",
    "agent-thread",
    "run-manifest",
    "lagged-metrics",
  ],
  verdictActions: [
    { id: "good", label: "Good", hotkey: "G", tone: "positive", workflowDecision: "approved" },
    { id: "bad", label: "Bad", hotkey: "B", tone: "negative", workflowDecision: "rejected" },
    {
      id: "rewind",
      label: "Rewind",
      hotkey: "R",
      tone: "warning",
      workflowDecision: "rewind",
      rewindToStage: "build",
    },
  ],
  visibleCriterionIds: [],
  quickTags: ["visual-jank", "pacing-slow", "audio-seam", "copy-unclear", "great-hook"],
  autoPlay: true,
  autoAdvance: true,
  mobileCompactMode: true,
});
