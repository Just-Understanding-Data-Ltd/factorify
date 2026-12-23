import { AttachmentRefSchema, WorkflowViewTabIdSchema } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { CustomizeViewModalStateSchema } from "@wb/features/runs/components/customize-workflow-view-modal";
import { SignalModalStateSchema } from "@wb/features/runs/components/send-signal-modal";
import { optStr } from "@wb/lib/field-schemas";

/** What was under way when an action ends, so that it ends nothing else. */
const DetailAction = Schema.Literals(["rewind", "send", "signal", "view"]);
export type DetailAction = typeof DetailAction.Type;

/** Everything that can happen on a run's page. */
export const DetailMsg = UiSchema.TaggedEnum({
  Refresh: {},
  /** The run has been read, for the first time or again. */
  Loaded: {},
  GoBack: {},
  /** To judge the run: with `entry`, by the review of that name that waits. */
  GoReview: { entry: optStr },
  GoWorkflow: { runId: Schema.String },
  SetTab: { tab: WorkflowViewTabIdSchema },
  ToggleInputResults: {},
  ToggleRelationships: {},
  SetCategory: { category: Schema.String },
  ToggleFailedOnly: {},
  ToggleCompactSort: {},
  ToggleGroupRow: { id: Schema.String },
  ToggleForgotten: {},
  /** Picked in the graph, or anywhere else but in the list itself. */
  ShowEntry: { name: Schema.String },
  NoteChanged: { key: Schema.String, value: Schema.String },
  RewindTo: { key: Schema.String, name: Schema.String },
  ToggleCollapseIdle: {},
  EventSearchChanged: { value: Schema.String },
  ToggleEventSort: {},
  ToggleEventRow: { eventId: Schema.String },
  OpenAgentDrawer: { stageId: Schema.String, sessionId: Schema.NullOr(Schema.String) },
  CloseAgentDrawer: {},
  DrawerSelectSession: { sessionId: Schema.String },
  DrawerProtocolChanged: { protocol: Schema.String },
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
  /** With `name`, to send the signal of that name that the run waits for. */
  OpenSignalModal: { name: optStr },
  CloseSignalModal: {},
  SignalChanged: { state: SignalModalStateSchema },
  SubmitSignal: {},
  OpenCustomizeView: {},
  CloseCustomizeView: {},
  CustomizeViewChanged: { state: CustomizeViewModalStateSchema },
  SaveCustomizeView: {},
  ResetCustomizeView: {},
  DrawerTurnSent: { sessionId: Schema.NullOr(Schema.String), message: Schema.String },
  ActionSucceeded: { action: DetailAction, message: Schema.String },
  ActionFailed: { action: DetailAction, message: Schema.String },
});
