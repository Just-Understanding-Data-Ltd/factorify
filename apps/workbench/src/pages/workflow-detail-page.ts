import { Schedule, Schema, Stream } from "effect";
import { Command, Head, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  AgentSessionDrawer,
  AgentDrawerStateSchema,
  initialAgentDrawerState,
} from "@wb/components/agent/agent-session-drawer";
import { QueryView } from "@wb/components/shell/query-view";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { CompactHistoryTable } from "@wb/components/workflows/compact-history-table";
import {
  CustomizeViewModalStateSchema,
  CustomizeWorkflowViewModal,
  DEFAULT_WORKFLOW_VIEW,
  formatMetaFieldsDraft,
  initialCustomizeViewState,
  parseMetaFieldsDraft,
} from "@wb/components/workflows/customize-workflow-view-modal";
import type { EntryActions } from "@wb/components/workflows/entry-detail";
import { EntryGraphView } from "@wb/components/workflows/entry-graph-view";
import { EntryTable } from "@wb/components/workflows/entry-table";
import { EventHistoryTable } from "@wb/components/workflows/event-history-table";
import { PendingActivitiesPanel } from "@wb/components/workflows/pending-activities-panel";
import { RunDagGraph } from "@wb/components/workflows/run-dag-graph";
import { RunWaitsPanel } from "@wb/components/workflows/run-waits-panel";
import {
  SendSignalModal,
  SignalModalStateSchema,
  initialSignalModalState,
  signalDraftFor,
} from "@wb/components/workflows/send-signal-modal";
import { TimelineWaterfall } from "@wb/components/workflows/timeline-waterfall";
import { WorkflowDetailTabBar } from "@wb/components/workflows/workflow-detail-tabs";
import { WorkflowInputResultsPanel } from "@wb/components/workflows/workflow-input-results";
import { WorkflowRelationshipsPanel } from "@wb/components/workflows/workflow-relationships";
import { WorkflowSummaryHeader } from "@wb/components/workflows/workflow-summary-header";
import { entrySignals, entryTimelineItems } from "@wb/domain/run-entries";
import { describeWaits } from "@wb/domain/run-waiting";
import { formatWorkbenchError } from "@wb/domain/errors";
import {
  WorkflowViewTabIdSchema,
  type WorkflowDetailViewConfig,
  type WorkflowViewSectionId,
  type WorkflowViewTabId,
} from "@wb/domain/types";
import { stageResumeRequest } from "@wb/domain/stage-resume";
import { turnProtocolField } from "@wb/domain/agent-turn";
import { buildCompactGroups, countPendingActivities } from "@wb/domain/workflow-history";
import {
  AddRunToBenchmarkCommand,
  CompactSessionCommand,
  RefreshTagsCommand,
  ResetWorkflowViewCommand,
  ResumeRunCommand,
  SaveWorkflowViewCommand,
  SendWorkflowSignalCommand,
  SpawnChildWorkflowCommand,
  SubmitVerdictCommand,
  UploadAttachmentsCommand,
  WorkflowHierarchyQuery,
} from "@wb/queries";
import { DetailMsg } from "@wb/pages/workflow-detail-message";
import { navigatePush, WorkbenchRoute } from "@wb/routes";

const toggleInList = (list: ReadonlyArray<string>, item: string): Array<string> =>
  list.includes(item) ? list.filter((x) => x !== item) : [...list, item];

export const WorkflowDetailPage = Html.component({
  name: "WorkflowDetailPage",
  props: Schema.Struct({
    runId: Schema.String,
    tab: Schema.optional(Schema.String),
    stage: Schema.optional(Schema.String),
    session: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    activeTab: WorkflowViewTabIdSchema,
    inputResultsExpanded: Schema.Boolean,
    relationshipsExpanded: Schema.Boolean,
    pendingExpanded: Schema.Boolean,
    showSpawnForm: Schema.Boolean,
    spawnStageId: Schema.String,
    spawnTitle: Schema.String,
    spawning: Schema.Boolean,
    categoryFilter: Schema.String,
    failedOnly: Schema.Boolean,
    compactSortDesc: Schema.Boolean,
    expandedGroupIds: Schema.Array(Schema.String),
    showForgotten: Schema.Boolean,
    collapseIdle: Schema.Boolean,
    eventSearch: Schema.String,
    eventSortDesc: Schema.Boolean,
    expandedEventIds: Schema.Array(Schema.String),
    selectedDagStage: Schema.String,
    dagZoomPct: Schema.Number,
    resumeNote: Schema.String,
    nodeInputsJson: Schema.String,
    resuming: Schema.Boolean,
    drawer: AgentDrawerStateSchema,
    signalModal: SignalModalStateSchema,
    customizeView: CustomizeViewModalStateSchema,
    userPickedTab: Schema.Boolean,
  }),
  message: DetailMsg,
  queries: {
    hierarchy: {
      query: WorkflowHierarchyQuery,
      args: ({ props, model }) => ({
        runId: props.runId,
        ...(model.drawer.sessionId ? { sessionId: model.drawer.sessionId } : props.session ? { sessionId: props.session } : {}),
      }),
    },
  },
}).make({
  init: ($) => {
    const initialTab =
      $.props.tab === "timeline" || $.props.tab === "history" || $.props.tab === "dag" ? $.props.tab : "compact";
    return {
      activeTab: initialTab,
      inputResultsExpanded: false,
      relationshipsExpanded: false,
      pendingExpanded: false,
      showSpawnForm: false,
      spawnStageId: $.props.stage ?? "generate",
      spawnTitle: "",
      spawning: false,
      categoryFilter: "all",
      failedOnly: false,
      compactSortDesc: false,
      expandedGroupIds: [],
      showForgotten: false,
      collapseIdle: false,
      eventSearch: "",
      eventSortDesc: false,
      expandedEventIds: [],
      selectedDagStage: $.props.stage ?? "",
      dagZoomPct: 90,
      resumeNote: "",
      nodeInputsJson: "",
      resuming: false,
      signalModal: initialSignalModalState,
      customizeView: initialCustomizeViewState,
      userPickedTab: Boolean($.props.tab),
      drawer: $.props.session
        ? {
            ...initialAgentDrawerState,
            open: true,
            runId: $.props.runId,
            stageId: $.props.stage ?? "generate",
            sessionId: $.props.session,
          }
        : { ...initialAgentDrawerState, runId: $.props.runId },
    };
  },
  head: ({ props }) => [Head.title(`${props.runId} · Workflows · Factorify`)],
  subscriptions: ({ model }) =>
    model.drawer.open
      ? [
          Subscription.make(
            "workbench/AgentDrawerLivePoll",
            Stream.fromSchedule(Schedule.spaced("2 seconds")).pipe(
              Stream.map(() => DetailMsg.Refresh()),
            ),
          ),
        ]
      : [],
  update: ($, message) =>
    DetailMsg.match(message, {
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "run-detail" }).pipe(Command.asNoop)),
      GoBack: () => $.run(navigatePush(WorkbenchRoute.Workflows({ search: {} }))),
      GoAnnotate: () => $.run(navigatePush(WorkbenchRoute.AnnotateRun({ params: { runId: $.props.runId }, search: {} }))),
      GoWorkflow: ({ runId }) => $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: {} }))),
      SetTab: ({ tab }) => $.evolve({ activeTab: tab, userPickedTab: true }),
      ToggleInputResults: () => $.evolve({ inputResultsExpanded: !$.model.inputResultsExpanded }),
      ToggleRelationships: () => $.evolve({ relationshipsExpanded: !$.model.relationshipsExpanded }),
      TogglePending: () => $.evolve({ pendingExpanded: !$.model.pendingExpanded }),
      ToggleSpawnForm: () => $.evolve({ showSpawnForm: !$.model.showSpawnForm }),
      SpawnStageChanged: ({ value }) => $.evolve({ spawnStageId: value }),
      SpawnTitleChanged: ({ value }) => $.evolve({ spawnTitle: value }),
      SubmitSpawnChild: () => {
        const hier = $.queries.hierarchy;
        const factoryId = hier._tag === "Success" ? hier.value.run.factory_id : "example-editorial";
        return $.evolve({ spawning: true }).run(
          SpawnChildWorkflowCommand.make({
            parentRunId: $.props.runId,
            parentStageId: $.model.spawnStageId.trim() || "generate",
            factoryId,
            title: $.model.spawnTitle.trim(),
            payloadJson: JSON.stringify({ spawnedFromUi: true }),
          }).pipe(
            Command.match({
              onSuccess: () => DetailMsg.ActionSucceeded({ message: "Child sub-workflow spawned & queued" }),
              onFailure: (e) => DetailMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      SetCategory: ({ category }) => $.evolve({ categoryFilter: category }),
      ToggleFailedOnly: () => $.evolve({ failedOnly: !$.model.failedOnly }),
      ToggleCompactSort: () => $.evolve({ compactSortDesc: !$.model.compactSortDesc }),
      ToggleGroupRow: ({ id }) => $.evolve({ expandedGroupIds: toggleInList($.model.expandedGroupIds, id) }),
      ToggleForgotten: () => $.evolve({ showForgotten: !$.model.showForgotten }),
      ShowEntry: ({ name }) => $.evolve({ activeTab: "dag", userPickedTab: true, selectedDagStage: name }),
      ToggleCollapseIdle: () => $.evolve({ collapseIdle: !$.model.collapseIdle }),
      EventSearchChanged: ({ value }) => $.evolve({ eventSearch: value }),
      ToggleEventSort: () => $.evolve({ eventSortDesc: !$.model.eventSortDesc }),
      ToggleEventRow: ({ eventId }) => $.evolve({ expandedEventIds: toggleInList($.model.expandedEventIds, eventId) }),
      SelectDagStage: ({ stageId }) => $.evolve({ selectedDagStage: stageId }),
      SetDagZoom: ({ pct }) => $.evolve({ dagZoomPct: pct }),
      ResumeNoteChanged: ({ value }) => $.evolve({ resumeNote: value }),
      NodeInputsChanged: ({ value }) => $.evolve({ nodeInputsJson: value }),
      SubmitDagResume: ({ stageId, source }) => {
        const request = stageResumeRequest({ runId: $.props.runId, stageId, draft: $.model, source });
        return request
          ? $.evolve({ resuming: true }).run(
              ResumeRunCommand.make(request).pipe(
                Command.match({
                  onSuccess: () => DetailMsg.ActionSucceeded({ message: `Workflow queued to resume from "${stageId}"` }),
                  onFailure: (e) => DetailMsg.ActionFailed({ message: formatWorkbenchError(e) }),
                }),
              ),
            )
          : $.model;
      },
      OpenAgentDrawer: ({ stageId, sessionId }) =>
        $.evolve({
          drawer: {
            ...initialAgentDrawerState,
            open: true,
            runId: $.props.runId,
            stageId,
            sessionId,
          },
        }),
      CloseAgentDrawer: () =>
        $.evolve({ drawer: { ...$.model.drawer, open: false, dragActive: false } }),
      DrawerSelectSession: ({ sessionId }) =>
        $.evolve({ drawer: { ...$.model.drawer, sessionId, protocolChosen: false } }),
      DrawerProtocolChanged: ({ protocol }) =>
        $.evolve({ drawer: { ...$.model.drawer, protocol, protocolChosen: true } }),
      DrawerCompact: () => {
        const d = $.model.drawer;
        return $.evolve({ drawer: { ...d, compacting: true, error: null } }).run(
          CompactSessionCommand.make({
            runId: $.props.runId,
            ...(d.sessionId ? { sessionId: d.sessionId } : {}),
            ...(d.stageId ? { stageId: d.stageId } : {}),
          }).pipe(
            Command.match({
              onSuccess: () => DetailMsg.ActionSucceeded({ message: "Context compacted and boundary recorded" }),
              onFailure: (e) => DetailMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      DrawerToggleWorkGroup: ({ groupId }) =>
        $.evolve({
          drawer: {
            ...$.model.drawer,
            expandedGroupIds: toggleInList($.model.drawer.expandedGroupIds, groupId),
          },
        }),
      DrawerToggleWorkItem: ({ itemId }) =>
        $.evolve({
          drawer: {
            ...$.model.drawer,
            expandedItemIds: toggleInList($.model.drawer.expandedItemIds, itemId),
          },
        }),
      DrawerResolveApproval: ({ approvalId, decision }) => {
        const hier = $.queries.hierarchy;
        const factoryId = hier._tag === "Success" ? hier.value.run.factory_id : "example-editorial";
        const verdict = decision === "approve" ? "good" : decision === "reject" ? "bad" : "needs-edit";
        return $.evolve({ drawer: { ...$.model.drawer, submitting: true } }).run(
          SubmitVerdictCommand.make({
            runId: $.props.runId,
            factoryId,
            approvalId,
            decision,
            verdict,
            reviewer: "operator",
            tags: [],
          }).pipe(
            Command.match({
              onSuccess: () => DetailMsg.ActionSucceeded({ message: `Approval ${decision} resolved` }),
              onFailure: (e) => DetailMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      DrawerPromptChanged: ({ value }) =>
        $.evolve({ drawer: { ...$.model.drawer, prompt: value, error: null } }),
      DrawerDragChanged: ({ active }) =>
        $.evolve({ drawer: { ...$.model.drawer, dragActive: active } }),
      DrawerFilesPicked: ({ files }) => {
        if (files.length === 0) return $.evolve({ drawer: { ...$.model.drawer, dragActive: false } });
        return $.evolve({
          drawer: { ...$.model.drawer, uploading: true, dragActive: false, error: null },
        }).run(
          UploadAttachmentsCommand.make({ runId: $.props.runId, files }).pipe(
            Command.match({
              onSuccess: (uploaded) => DetailMsg.DrawerFilesUploaded({ uploaded }),
              onFailure: (e) => DetailMsg.DrawerUploadFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      DrawerFilesUploaded: ({ uploaded }) =>
        $.evolve({
          drawer: {
            ...$.model.drawer,
            uploading: false,
            attachments: [...$.model.drawer.attachments, ...uploaded],
          },
        }),
      DrawerUploadFailed: ({ message: errMsg }) =>
        $.evolve({ drawer: { ...$.model.drawer, uploading: false, error: errMsg } }),
      DrawerRemoveAttachment: ({ artifactId }) =>
        $.evolve({
          drawer: {
            ...$.model.drawer,
            attachments: $.model.drawer.attachments.filter((a) => a.artifactId !== artifactId),
          },
        }),
      DrawerSelectForkTurn: ({ turnIndex }) =>
        $.evolve({ drawer: { ...$.model.drawer, forkFromTurn: turnIndex } }),
      DrawerSubmit: ({ mode }) => {
        const d = $.model.drawer;
        if (!d.prompt.trim() && d.attachments.length === 0) {
          return $.evolve({
            drawer: { ...d, error: "Enter steering instructions or attach an image/video first." },
          });
        }
        return $.evolve({ drawer: { ...d, submitting: true, error: null } }).run(
          ResumeRunCommand.make({
            runId: $.props.runId,
            fromStage: d.stageId || "generate",
            invalidateDownstream: true,
            mode,
            ...(d.prompt.trim() ? { prompt: d.prompt.trim() } : {}),
            ...(d.attachments.length > 0 ? { attachmentIds: d.attachments.map((a) => a.artifactId) } : {}),
            ...(d.sessionId ? { sessionId: d.sessionId } : {}),
            ...turnProtocolField(d),
            ...(mode === "fork" && d.forkFromTurn !== null ? { forkFromTurn: d.forkFromTurn } : {}),
          }).pipe(
            Command.match({
              onSuccess: (res) =>
                DetailMsg.DrawerTurnSent({
                  sessionId: res.sessionId ?? d.sessionId,
                  message:
                    mode === "fork"
                      ? `Forked session and queued resume from "${d.stageId}"`
                      : `Sent turn to agent at "${d.stageId}"`,
                }),
              onFailure: (e) => DetailMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      OpenSignalModal: () => {
        const hier = $.queries.hierarchy;
        const entries = hier._tag === "Success" ? hier.value.workflowRun?.entries : undefined;
        const draft = signalDraftFor($.model.signalModal, entries && entrySignals(entries));
        return $.evolve({ signalModal: { ...draft, open: true, error: null } });
      },
      CloseSignalModal: () =>
        $.evolve({
          signalModal: { ...$.model.signalModal, open: false, sending: false, error: null },
        }),
      SignalPresetSelected: ({ signalName, payloadJson, wakeRun }) =>
        $.evolve({
          signalModal: { ...$.model.signalModal, signalName, payloadJson, wakeRun, error: null },
        }),
      SignalNameChanged: ({ value }) =>
        $.evolve({ signalModal: { ...$.model.signalModal, signalName: value, error: null } }),
      SignalStageChanged: ({ value }) =>
        $.evolve({ signalModal: { ...$.model.signalModal, stageId: value } }),
      SignalPayloadChanged: ({ value }) =>
        $.evolve({ signalModal: { ...$.model.signalModal, payloadJson: value, error: null } }),
      SignalNoteChanged: ({ value }) =>
        $.evolve({ signalModal: { ...$.model.signalModal, note: value } }),
      SignalWakeToggled: () =>
        $.evolve({ signalModal: { ...$.model.signalModal, wakeRun: !$.model.signalModal.wakeRun } }),
      SubmitSignal: () => {
        const s = $.model.signalModal;
        const sigName = s.signalName.trim();
        if (!sigName) return $;
        return $.evolve({ signalModal: { ...s, sending: true, error: null } }).run(
          SendWorkflowSignalCommand.make({
            runId: $.props.runId,
            signalName: sigName,
            payloadJson: s.payloadJson.trim() || "{}",
            ...(s.note.trim() ? { note: s.note.trim() } : {}),
            ...(s.stageId.trim() ? { stageId: s.stageId.trim() } : {}),
            wakeRun: s.wakeRun,
          }).pipe(
            Command.match({
              onSuccess: () =>
                DetailMsg.ActionSucceeded({
                  message: `Delivered signal "${sigName}"`,
                }),
              onFailure: (e) => DetailMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      OpenCustomizeView: () => {
        const cur: WorkflowDetailViewConfig =
          $.queries.hierarchy._tag === "Success" && $.queries.hierarchy.value.workflowViewConfig
            ? $.queries.hierarchy.value.workflowViewConfig
            : DEFAULT_WORKFLOW_VIEW;
        return $.evolve({
          customizeView: {
            open: true,
            draft: cur,
            metaFieldsText: formatMetaFieldsDraft(cur.customMetadataFields),
            saving: false,
          },
        });
      },
      CloseCustomizeView: () =>
        $.evolve({ customizeView: { ...$.model.customizeView, open: false, saving: false } }),
      CustomizeDefaultTab: ({ tab }) => {
        const cur = $.model.customizeView.draft ?? DEFAULT_WORKFLOW_VIEW;
        const visibleTabs: ReadonlyArray<WorkflowViewTabId> = cur.visibleTabs.includes(tab)
          ? cur.visibleTabs
          : [...cur.visibleTabs, tab];
        return $.evolve({
          customizeView: { ...$.model.customizeView, draft: { ...cur, defaultTab: tab, visibleTabs } },
        });
      },
      CustomizeToggleTab: ({ tab }) => {
        const cur = $.model.customizeView.draft ?? DEFAULT_WORKFLOW_VIEW;
        const exists = cur.visibleTabs.includes(tab);
        const nextTabs = exists
          ? cur.visibleTabs.length > 1
            ? cur.visibleTabs.filter((t) => t !== tab)
            : cur.visibleTabs
          : [...cur.visibleTabs, tab];
        const nextDefault = nextTabs.includes(cur.defaultTab) ? cur.defaultTab : (nextTabs[0] ?? cur.defaultTab);
        return $.evolve({
          customizeView: {
            ...$.model.customizeView,
            draft: { ...cur, visibleTabs: nextTabs, defaultTab: nextDefault },
          },
        });
      },
      CustomizeToggleSection: ({ sectionId }) => {
        const cur = $.model.customizeView.draft ?? DEFAULT_WORKFLOW_VIEW;
        const has = cur.sections.some((s) => s.id === sectionId);
        const nextSections = has
          ? cur.sections.map((s) => (s.id === sectionId ? { ...s, enabled: !s.enabled } : s))
          : [...cur.sections, { id: sectionId, enabled: false, defaultExpanded: true }];
        return $.evolve({
          customizeView: { ...$.model.customizeView, draft: { ...cur, sections: nextSections } },
        });
      },
      CustomizeToggleAction: ({ action }) => {
        const cur = $.model.customizeView.draft ?? DEFAULT_WORKFLOW_VIEW;
        return $.evolve({
          customizeView: {
            ...$.model.customizeView,
            draft: { ...cur, actions: { ...cur.actions, [action]: !cur.actions[action] } },
          },
        });
      },
      CustomizeMetaFields: ({ value }) =>
        $.evolve({ customizeView: { ...$.model.customizeView, metaFieldsText: value } }),
      SaveCustomizeView: () => {
        if ($.queries.hierarchy._tag !== "Success") return $;
        const factoryId = $.queries.hierarchy.value.run.factory_id;
        const cur = $.model.customizeView.draft ?? DEFAULT_WORKFLOW_VIEW;
        const nextCfg: WorkflowDetailViewConfig = {
          ...cur,
          factoryId,
          customMetadataFields: parseMetaFieldsDraft($.model.customizeView.metaFieldsText),
        };
        return $.evolve({ customizeView: { ...$.model.customizeView, saving: true } }).run(
          SaveWorkflowViewCommand.make({ factoryId, config: nextCfg }).pipe(
            Command.match({
              onSuccess: () => DetailMsg.ActionSucceeded({ message: "Saved workflow detail view layout" }),
              onFailure: (e) => DetailMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      AddToBenchmark: () =>
        $.run(
          AddRunToBenchmarkCommand.make({ suiteId: "auto", runId: $.props.runId }).pipe(
            Command.match({
              onSuccess: (r) =>
                DetailMsg.ActionSucceeded({
                  message: r.createdNew
                    ? `Added run to "${r.suite.name}" benchmark suite`
                    : `Already frozen in "${r.suite.name}" benchmark suite`,
                }),
              onFailure: (e) => DetailMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      ResetCustomizeView: () => {
        if ($.queries.hierarchy._tag !== "Success") return $;
        const factoryId = $.queries.hierarchy.value.run.factory_id;
        return $.evolve({ customizeView: { ...$.model.customizeView, saving: true } }).run(
          ResetWorkflowViewCommand.make({ factoryId }).pipe(
            Command.match({
              onSuccess: () => DetailMsg.ActionSucceeded({ message: "Reset workflow view to default" }),
              onFailure: (e) => DetailMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      DrawerTurnSent: ({ sessionId, message: text }) =>
        $.send(ToastProvider, toast.success({ id: `wf-turn-${sessionId ?? "new"}`, title: text })).evolve({
          drawer: {
            ...$.model.drawer,
            sessionId: sessionId ?? $.model.drawer.sessionId,
            submitting: false,
            prompt: "",
            attachments: [],
            forkFromTurn: null,
            error: null,
          },
        }),
      ActionSucceeded: ({ message: text, closeDrawer }) =>
        $.send(ToastProvider, toast.success({ id: `wf-${text}`, title: text })).evolve({
          spawning: false,
          showSpawnForm: false,
          spawnTitle: "",
          resuming: false,
          resumeNote: "",
          signalModal: { ...$.model.signalModal, sending: false, note: "", error: null },
          customizeView: { ...$.model.customizeView, open: false, saving: false },
          // The composer (prompt, attachments, fork point) is cleared only by DrawerTurnSent, so
          // an unrelated action never throws away a turn the operator is still writing.
          drawer: {
            ...$.model.drawer,
            open: closeDrawer ? false : $.model.drawer.open,
            compacting: false,
            submitting: false,
            error: null,
          },
        }),
      ActionFailed: ({ message: text }) =>
        $.send(ToastProvider, toast.error({ id: "wf-err", title: "Workflow action failed", description: text })).evolve({
          spawning: false,
          resuming: false,
          signalModal: { ...$.model.signalModal, sending: false, error: text },
          customizeView: { ...$.model.customizeView, saving: false },
          drawer: { ...$.model.drawer, compacting: false, submitting: false, error: text },
        }),
    }),
  view: (h, model) =>
    QueryView(h, h.queries.hierarchy, {
      errorTitle: "Unable to load workflow execution",
      onRetry: DetailMsg.Refresh(),
      render: (data) => {
        // A typed workflow's run is shown by its journal's entries, any other by its factory's stages.
        const { workflowRun } = data;
        const entries = workflowRun?.entries;
        const groups = entries ? [] : buildCompactGroups(data);
        const entryActions: EntryActions<typeof DetailMsg.Type> = {
          resuming: model.resuming,
          onRewind: (name) => DetailMsg.SubmitDagResume({ stageId: name, source: effectiveTab === "dag" ? "dag" : "quick" }),
          onOpenRun: (runId) => DetailMsg.GoWorkflow({ runId }),
          sessionOf: (name) => data.sessions.find((session) => session.stage_id === name)?.session_id ?? null,
          onOpenAgent: (stageId, sessionId) => DetailMsg.OpenAgentDrawer({ stageId, sessionId }),
        };
        const pending = countPendingActivities(groups);

        const viewCfg = data.workflowViewConfig ?? DEFAULT_WORKFLOW_VIEW;
        const isSecEnabled = (id: WorkflowViewSectionId): boolean => {
          const found = viewCfg.sections.find((s) => s.id === id);
          return found ? found.enabled : true;
        };
        const allTabs: ReadonlyArray<{ readonly id: WorkflowViewTabId; readonly label: string; readonly count?: number }> = [
          entries
            ? { id: "compact", label: "Entries", count: entries.filter((entry) => entry.status !== "forgotten").length }
            : { id: "compact", label: "Compact", count: groups.length },
          { id: "timeline", label: "Timeline" },
          { id: "history", label: "Event History", count: data.events.length },
          { id: "dag", label: entries ? "Graph" : "DAG Graph" },
        ];
        const tabs = allTabs.filter((t) => viewCfg.visibleTabs.includes(t.id));
        const effectiveTab: WorkflowViewTabId = model.userPickedTab
          ? (viewCfg.visibleTabs.includes(model.activeTab) ? model.activeTab : (tabs[0]?.id ?? "compact"))
          : (viewCfg.visibleTabs.includes(viewCfg.defaultTab) ? viewCfg.defaultTab : (tabs[0]?.id ?? "compact"));

        const hasPending = pending.length > 0;
        const hasChildren = data.childrenTree.length > 0;

        return h.div.class("space-y-3").children(
          WorkflowSummaryHeader(h, {
            data,
            onBack: DetailMsg.GoBack(),
            onRefresh: DetailMsg.Refresh(),
            onOpenAnnotate: DetailMsg.GoAnnotate(),
            onSelectBreadcrumb: (runId) => DetailMsg.GoWorkflow({ runId }),
            onOpenAgentDrawer: (stageId, sessionId) => DetailMsg.OpenAgentDrawer({ stageId, sessionId }),
            onOpenSignalModal: DetailMsg.OpenSignalModal(),
            onOpenCustomizeView: DetailMsg.OpenCustomizeView(),
            onAddToBenchmark: DetailMsg.AddToBenchmark(),
            viewConfig: viewCfg,
          }),

          workflowRun
            ? RunWaitsPanel(h, {
                waits: describeWaits(data.run, workflowRun),
                onOpenRun: (runId) => DetailMsg.GoWorkflow({ runId }),
                onSelectEntry: (name) => DetailMsg.ShowEntry({ name }),
              })
            : null,

          WorkflowDetailTabBar(h, {
            tabs,
            activeTab: effectiveTab,
            showRelationshipsToggle: isSecEnabled("relationships"),
            relationshipsExpanded: model.relationshipsExpanded,
            childCount: data.childrenTree.length,
            showPendingToggle: isSecEnabled("pending_activities"),
            pendingExpanded: model.pendingExpanded,
            pendingCount: pending.length,
            onSelectTab: (tab) => DetailMsg.SetTab({ tab }),
            onToggleRelationships: DetailMsg.ToggleRelationships(),
            onTogglePending: DetailMsg.TogglePending(),
          }),

          // Collapsible 38px Input and Results strip (collapsed by default)
          isSecEnabled("input_results")
            ? WorkflowInputResultsPanel(h, {
                data,
                expanded: model.inputResultsExpanded,
                onToggle: DetailMsg.ToggleInputResults(),
              })
            : null,

          // Only show Relationships or Pending panels when toggled open or when children/pending exist and expanded
          isSecEnabled("relationships") && (model.relationshipsExpanded || hasChildren)
            ? WorkflowRelationshipsPanel(h, {
                data,
                expanded: model.relationshipsExpanded || hasChildren,
                showSpawnForm: model.showSpawnForm,
                spawnStageId: model.spawnStageId,
                spawnTitle: model.spawnTitle,
                spawning: model.spawning,
                onToggleExpand: DetailMsg.ToggleRelationships(),
                onToggleSpawnForm: DetailMsg.ToggleSpawnForm(),
                onSpawnStageInput: (value) => DetailMsg.SpawnStageChanged({ value }),
                onSpawnTitleInput: (value) => DetailMsg.SpawnTitleChanged({ value }),
                onSubmitSpawn: DetailMsg.SubmitSpawnChild(),
                onOpenWorkflow: (runId) => DetailMsg.GoWorkflow({ runId }),
              })
            : null,

          isSecEnabled("pending_activities") && hasPending && model.pendingExpanded
            ? PendingActivitiesPanel(h, {
                pending,
                expanded: true,
                onToggle: DetailMsg.TogglePending(),
                onOpenAgent: (stageId, sessionId) => DetailMsg.OpenAgentDrawer({ stageId, sessionId }),
              })
            : null,

          // Clean borderless-framed History / Timeline / DAG main viewport
          h.div.class("rounded-lg border border-border/60 bg-zinc-950/75 p-3 sm:p-4").children(
            effectiveTab === "compact"
              ? entries
                ? EntryTable(h, {
                    runId: data.run.id,
                    entries,
                    unfinishedOnly: model.failedOnly,
                    newestFirst: model.compactSortDesc,
                    expandedIds: model.expandedGroupIds,
                    showForgotten: model.showForgotten,
                    actions: entryActions,
                    onToggleUnfinishedOnly: DetailMsg.ToggleFailedOnly(),
                    onToggleSort: DetailMsg.ToggleCompactSort(),
                    onToggleRow: (id) => DetailMsg.ToggleGroupRow({ id }),
                    onToggleForgotten: DetailMsg.ToggleForgotten(),
                  })
                : CompactHistoryTable(h, {
                    groups,
                    categoryFilter: model.categoryFilter,
                    failedOnly: model.failedOnly,
                    sortDesc: model.compactSortDesc,
                    expandedIds: model.expandedGroupIds,
                    onSetCategory: (cat) => DetailMsg.SetCategory({ category: cat }),
                    onToggleFailedOnly: DetailMsg.ToggleFailedOnly(),
                    onToggleSort: DetailMsg.ToggleCompactSort(),
                    onToggleRow: (id) => DetailMsg.ToggleGroupRow({ id }),
                    onOpenAgent: (stageId, sessionId) => DetailMsg.OpenAgentDrawer({ stageId, sessionId }),
                    onOpenChildWorkflow: (runId) => DetailMsg.GoWorkflow({ runId }),
                    resuming: model.resuming,
                    onQuickResumeStage: (stageId) => DetailMsg.SubmitDagResume({ stageId, source: "quick" }),
                  })
              : effectiveTab === "timeline"
                ? TimelineWaterfall(h, {
                    groups: entries ? entryTimelineItems(entries) : groups,
                    collapseIdle: model.collapseIdle,
                    onToggleCollapseIdle: DetailMsg.ToggleCollapseIdle(),
                    onSelectBar: (stageId, sessionId, childRunId) =>
                      childRunId
                        ? DetailMsg.GoWorkflow({ runId: childRunId })
                        : entries
                          ? DetailMsg.ShowEntry({ name: stageId })
                          : DetailMsg.OpenAgentDrawer({ stageId, sessionId }),
                  })
                : effectiveTab === "history"
                  ? EventHistoryTable(h, {
                      runId: data.run.id,
                      events: data.events,
                      search: model.eventSearch,
                      sortDesc: model.eventSortDesc,
                      expandedEventIds: model.expandedEventIds,
                      onSearch: (value) => DetailMsg.EventSearchChanged({ value }),
                      onToggleSort: DetailMsg.ToggleEventSort(),
                      onToggleEvent: (eventId) => DetailMsg.ToggleEventRow({ eventId }),
                    })
                  : entries
                    ? EntryGraphView(h, {
                        runId: data.run.id,
                        entries,
                        selectedName: model.selectedDagStage,
                        zoomPct: model.dagZoomPct,
                        note: model.resumeNote,
                        actions: entryActions,
                        onSelect: (stageId) => DetailMsg.SelectDagStage({ stageId }),
                        onZoomChange: (pct) => DetailMsg.SetDagZoom({ pct }),
                        onNoteInput: (value) => DetailMsg.ResumeNoteChanged({ value }),
                      })
                    : RunDagGraph(h, {
                        data,
                        selectedStageId: model.selectedDagStage || data.run.current_stage,
                        zoomPct: model.dagZoomPct,
                        resumeNote: model.resumeNote,
                        nodeInputsJson: model.nodeInputsJson,
                        resuming: model.resuming,
                        onSelectStage: (stageId) => DetailMsg.SelectDagStage({ stageId }),
                        onZoomChange: (pct) => DetailMsg.SetDagZoom({ pct }),
                        onResumeNoteInput: (value) => DetailMsg.ResumeNoteChanged({ value }),
                        onNodeInputsInput: (value) => DetailMsg.NodeInputsChanged({ value }),
                        onSubmitResume: (stageId) => DetailMsg.SubmitDagResume({ stageId, source: "dag" }),
                        onOpenAgentDrawer: (stageId, sessionId) => DetailMsg.OpenAgentDrawer({ stageId, sessionId }),
                      }),
          ),

          AgentSessionDrawer(h, {
            state: model.drawer,
            sessions: data.sessions,
            messages: data.agentThread,
            streamItems: data.streamItems ?? [],
            pendingApprovals: data.pendingApprovals,
            onClose: DetailMsg.CloseAgentDrawer(),
            onSelectSession: (sessionId) => DetailMsg.DrawerSelectSession({ sessionId }),
            onProtocolChange: (protocol) => DetailMsg.DrawerProtocolChanged({ protocol }),
            onCompact: DetailMsg.DrawerCompact(),
            onToggleWorkGroup: (groupId) => DetailMsg.DrawerToggleWorkGroup({ groupId }),
            onToggleWorkItem: (itemId) => DetailMsg.DrawerToggleWorkItem({ itemId }),
            onResolveApproval: (approvalId, decision) => DetailMsg.DrawerResolveApproval({ approvalId, decision }),
            onPromptInput: (value) => DetailMsg.DrawerPromptChanged({ value }),
            onPickFiles: (files) => DetailMsg.DrawerFilesPicked({ files }),
            onRemoveAttachment: (artifactId) => DetailMsg.DrawerRemoveAttachment({ artifactId }),
            onSetDragActive: (active) => DetailMsg.DrawerDragChanged({ active }),
            onSelectForkTurn: (turnIndex) => DetailMsg.DrawerSelectForkTurn({ turnIndex }),
            onSubmit: (mode) => DetailMsg.DrawerSubmit({ mode }),
          }),

          SendSignalModal(h, {
            runId: data.run.id,
            state: model.signalModal,
            signals: data.signals ?? [],
            entrySignals: entries && entrySignals(entries),
            onClose: DetailMsg.CloseSignalModal(),
            onSelectPreset: (signalName, payloadJson, wakeRun) =>
              DetailMsg.SignalPresetSelected({ signalName, payloadJson, wakeRun }),
            onSignalNameInput: (value) => DetailMsg.SignalNameChanged({ value }),
            onStageInput: (value) => DetailMsg.SignalStageChanged({ value }),
            onPayloadInput: (value) => DetailMsg.SignalPayloadChanged({ value }),
            onNoteInput: (value) => DetailMsg.SignalNoteChanged({ value }),
            onToggleWakeRun: DetailMsg.SignalWakeToggled(),
            onSubmit: DetailMsg.SubmitSignal(),
          }),

          CustomizeWorkflowViewModal(h, {
            factoryId: data.run.factory_id,
            state: model.customizeView,
            currentConfig: viewCfg,
            onClose: DetailMsg.CloseCustomizeView(),
            onChangeDefaultTab: (tab) => DetailMsg.CustomizeDefaultTab({ tab }),
            onToggleTab: (tab) => DetailMsg.CustomizeToggleTab({ tab }),
            onToggleSection: (sectionId) => DetailMsg.CustomizeToggleSection({ sectionId }),
            onToggleAction: (action) => DetailMsg.CustomizeToggleAction({ action }),
            onMetaFieldsInput: (value) => DetailMsg.CustomizeMetaFields({ value }),
            onReset: DetailMsg.ResetCustomizeView(),
            onSave: DetailMsg.SaveCustomizeView(),
          }),
        );
      },
    }),
});
