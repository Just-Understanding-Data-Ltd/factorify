import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { CustomizeViewModalStateSchema } from "@wb/components/workflows/customize-workflow-view-modal";
import { SignalModalStateSchema } from "@wb/components/workflows/send-signal-modal";
import { AttachmentRefSchema, WorkflowViewTabIdSchema } from "@wb/domain/types";

/** What was under way when an action ends, so that it ends nothing else. */
const DetailAction = Schema.Literals(["rewind", "compact", "send", "signal", "view", "benchmark"]);
export type DetailAction = typeof DetailAction.Type;

/** Everything that can happen on a run's page. */
export const DetailMsg = UiSchema.TaggedEnum({
  Refresh: {},
  GoBack: {},
  GoAnnotate: {},
  GoWorkflow: { runId: Schema.String },
  SetTab: { tab: WorkflowViewTabIdSchema },
  ToggleInputResults: {},
  ToggleRelationships: {},
  SetCategory: { category: Schema.String },
  ToggleFailedOnly: {},
  ToggleCompactSort: {},
  ToggleGroupRow: { id: Schema.String },
  ToggleForgotten: {},
  ShowEntry: { name: Schema.String },
  ToggleCollapseIdle: {},
  EventSearchChanged: { value: Schema.String },
  ToggleEventSort: {},
  ToggleEventRow: { eventId: Schema.String },
  SelectDagStage: { stageId: Schema.String },
  SetDagZoom: { pct: Schema.Number },
  ResumeNoteChanged: { value: Schema.String },
  RewindTo: { name: Schema.String, withNote: Schema.Boolean },
  OpenAgentDrawer: { stageId: Schema.String, sessionId: Schema.NullOr(Schema.String) },
  CloseAgentDrawer: {},
  DrawerSelectSession: { sessionId: Schema.String },
  DrawerProtocolChanged: { protocol: Schema.String },
  DrawerCompact: {},
  DrawerToggleWorkGroup: { groupId: Schema.String },
  DrawerToggleWorkItem: { itemId: Schema.String },
  DrawerResolveApproval: { approvalId: Schema.String, decision: Schema.Literals(["approve", "reject", "rewind"]) },
  DrawerPromptChanged: { value: Schema.String },
  DrawerDragChanged: { active: Schema.Boolean },
  DrawerFilesPicked: { files: Schema.Array(Schema.instanceOf(File)) },
  DrawerFilesUploaded: { uploaded: Schema.Array(AttachmentRefSchema) },
  DrawerUploadFailed: { message: Schema.String },
  DrawerRemoveAttachment: { artifactId: Schema.String },
  DrawerSelectForkTurn: { turnIndex: Schema.NullOr(Schema.Number) },
  DrawerSubmit: { mode: Schema.Literals(["resume", "fork"]) },
  OpenSignalModal: {},
  CloseSignalModal: {},
  SignalChanged: { state: SignalModalStateSchema },
  SubmitSignal: {},
  OpenCustomizeView: {},
  CloseCustomizeView: {},
  CustomizeViewChanged: { state: CustomizeViewModalStateSchema },
  SaveCustomizeView: {},
  ResetCustomizeView: {},
  AddToBenchmark: {},
  DrawerTurnSent: { sessionId: Schema.NullOr(Schema.String), message: Schema.String },
  ActionSucceeded: { action: DetailAction, message: Schema.String },
  ActionFailed: { action: DetailAction, message: Schema.String },
});
