import { type WorkflowViewTabId, WorkflowViewTabIdSchema } from "@factorify/application/control-plane/schemas";
import { Schedule, Schema, Stream } from "effect";
import { Head, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  AgentSessionDrawer,
  type AgentDrawerState,
  AgentDrawerStateSchema,
  initialAgentDrawerState,
} from "@wb/features/runs/components/agent-session-drawer";
import { QueryView } from "@wb/components/shared/query-view";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { CompactHistoryTable } from "@wb/features/runs/components/compact-history-table";
import {
  type CustomizeViewModalState,
  CustomizeViewModalStateSchema,
  CustomizeWorkflowViewModal,
  formatMetaFieldsDraft,
  initialCustomizeViewState,
  isSectionShown,
  parseMetaFieldsDraft,
} from "@wb/features/runs/components/customize-workflow-view-modal";
import type { EntryActions } from "@wb/features/runs/components/entry-detail";
import { EntryGraph } from "@wb/features/runs/components/entry-graph-view";
import { EntryTable } from "@wb/features/runs/components/entry-table";
import { EventHistoryTable } from "@wb/features/runs/components/event-history-table";
import { RunDivergedNotice } from "@wb/features/runs/components/run-diverged-notice";
import { RunWaitsPanel } from "@wb/features/runs/components/run-waits-panel";
import {
  SendSignalModal,
  type SignalModalState,
  SignalModalStateSchema,
  initialSignalModalState,
  signalDraftFor,
} from "@wb/features/runs/components/send-signal-modal";
import { TimelineWaterfall } from "@wb/features/runs/components/timeline-waterfall";
import { WorkflowDetailTabBar } from "@wb/features/runs/components/workflow-detail-tabs";
import { WorkflowInputResultsPanel } from "@wb/features/runs/components/workflow-input-results";
import { WorkflowRelationshipsPanel } from "@wb/features/runs/components/workflow-relationships";
import { WorkflowSummaryHeader } from "@wb/features/runs/components/workflow-summary-header";
import { showRow } from "@wb/features/runs/components/history-table";
import { currentEntries, entryKey, entrySignals, isUnfinished } from "@wb/lib/run-entries";
import { describeWaits } from "@wb/features/runs/run-waiting";
import type { WorkflowHierarchyData } from "@wb/lib/types";
import { turnProtocolField } from "@wb/features/runs/agent-turn";
import { buildCompactGroups, entryTimelineItems } from "@wb/features/runs/workflow-history";
import { toggled } from "@wb/lib/utils";
import { AddRunToBenchmarkCommand } from "@wb/features/benchmarks/queries";
import { SubmitReviewCommand } from "@wb/features/review/queries";
import {
  ResetWorkflowViewCommand,
  ResumeRunCommand,
  SaveWorkflowViewCommand,
  SendWorkflowSignalCommand,
  UploadAttachmentsCommand,
  WorkflowHierarchyQuery,
} from "@wb/features/runs/queries";
import { refresh } from "@wb/lib/queries";
import { answeredBy, loadedOr } from "@wb/lib/results";
import { NullableString } from "@wb/lib/field-schemas";
import { type DetailAction, DetailMsg } from "@wb/features/runs/workflow-detail-message";
import { navigatePush, openRun, reviewRun, WorkbenchRoute } from "@wb/lib/routes";

const failed = (action: DetailAction) => (message: string) => DetailMsg.ActionFailed({ action, message });
/** How the page hears that an action ended, and what it says once that went well. */
const ends = (action: DetailAction, message: string) => answeredBy(failed(action))(() => DetailMsg.ActionSucceeded({ action, message }));

const hasChildRuns = (data: WorkflowHierarchyData | null) => data !== null && data.childrenTree.length > 0;

const DetailModel = Schema.Struct({
  activeTab: WorkflowViewTabIdSchema,
  inputResultsExpanded: Schema.Boolean,
  /** Null until a person opens or closes them: they show while the run has child runs. */
  relationshipsExpanded: Schema.NullOr(Schema.Boolean),
  categoryFilter: Schema.String,
  failedOnly: Schema.Boolean,
  compactSortDesc: Schema.Boolean,
  expandedGroupIds: Schema.Array(Schema.String),
  showForgotten: Schema.Boolean,
  collapseIdle: Schema.Boolean,
  eventSearch: Schema.String,
  eventSortDesc: Schema.Boolean,
  expandedEventIds: Schema.Array(Schema.String),
  /** The step that the link names, until the run has been read. */
  wantedStep: NullableString,
  /** The key of the entry that is marked in the list and in the graph. */
  selectedEntry: NullableString,
  /** What was typed for each entry to do differently, by the entry's key. */
  notes: Schema.Record(Schema.String, Schema.String),
  /** The key of the entry that the run is being sent back to. */
  goingBackTo: NullableString,
  drawer: AgentDrawerStateSchema,
  signalModal: SignalModalStateSchema,
  customizeView: CustomizeViewModalStateSchema,
  userPickedTab: Schema.Boolean,
});

/**
 * The page once an action has ended. Only a turn that was sent clears the composer (DrawerTurnSent),
 * so no other action throws away what the operator is writing.
 */
const afterAction = (model: typeof DetailModel.Type, action: DetailAction, error: string | null): Partial<typeof DetailModel.Type> => {
  switch (action) {
    case "rewind": {
      const notes = Object.fromEntries(Object.entries(model.notes).filter(([key]) => error !== null || key !== model.goingBackTo));
      return { goingBackTo: null, notes };
    }
    case "send":
      return { drawer: { ...model.drawer, submitting: false, error } };
    case "signal":
      return { signalModal: { ...model.signalModal, sending: false, error, ...(error ? {} : { note: "" }) } };
    case "view":
      return { customizeView: { ...model.customizeView, saving: false, ...(error ? {} : { open: false }) } };
    case "benchmark":
      return {};
  }
};

export const WorkflowDetailPage = Html.component({
  name: "WorkflowDetailPage",
  props: Schema.Struct({
    runId: Schema.String,
    tab: Schema.optional(Schema.String),
    stage: Schema.optional(Schema.String),
    session: Schema.optional(Schema.String),
  }),
  model: DetailModel,
  message: DetailMsg,
  queries: {
    hierarchy: {
      query: WorkflowHierarchyQuery,
      args: ({ props, model }) => ({
        runId: props.runId,
        ...(model.drawer.sessionId ? { sessionId: model.drawer.sessionId } : props.session ? { sessionId: props.session } : {}),
      }),
      onChange: (result) => (result._tag === "Success" && !result.waiting ? DetailMsg.Loaded() : undefined),
    },
  },
}).make({
  init: ($) => {
    const { tab } = $.props;
    return {
      // Any other name is one of an older version, such as that of the graph, which stands above the entries now.
      activeTab: tab === "timeline" || tab === "history" ? tab : "compact",
      inputResultsExpanded: false,
      relationshipsExpanded: null,
      categoryFilter: "all",
      failedOnly: false,
      compactSortDesc: false,
      expandedGroupIds: [],
      showForgotten: false,
      collapseIdle: false,
      eventSearch: "",
      eventSortDesc: false,
      expandedEventIds: [],
      // A link to a conversation opens that, over the page.
      wantedStep: $.props.session ? null : ($.props.stage ?? null),
      selectedEntry: null,
      notes: {},
      goingBackTo: null,
      signalModal: initialSignalModalState,
      customizeView: initialCustomizeViewState,
      userPickedTab: Boolean(tab),
      drawer: $.props.session
        ? {
            ...initialAgentDrawerState,
            open: true,
            runId: $.props.runId,
            stageId: $.props.stage ?? "",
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
  update: ($, message) => {
    const hierarchy = loadedOr($.queries.hierarchy, null);
    const drawer = (change: Partial<AgentDrawerState>) => $.evolve({ drawer: { ...$.model.drawer, ...change } });
    const signalModal = (change: Partial<SignalModalState>) => $.evolve({ signalModal: { ...$.model.signalModal, ...change } });
    const customizeView = (change: Partial<CustomizeViewModalState>) => $.evolve({ customizeView: { ...$.model.customizeView, ...change } });
    /** Opens an entry in the list and brings it into view. What was open there makes room, so that it stays near the graph. */
    const showEntry = (name: string, change: Partial<typeof DetailModel.Type>) => {
      const entry = currentEntries(hierarchy?.workflowRun?.entries ?? []).find((each) => each.name === name);
      if (entry === undefined) return $.evolve(change);
      const key = entryKey(entry);
      return $.evolve({ ...change, selectedEntry: key, expandedGroupIds: [key], failedOnly: $.model.failedOnly && isUnfinished(entry) }).run(showRow(key));
    };

    return DetailMsg.match(message, {
      Refresh: () => $.run(refresh("run-detail")),
      Loaded: () => {
        const { wantedStep } = $.model;
        if (wantedStep === null) return $.model;
        return showEntry(wantedStep, { wantedStep: null, ...($.props.tab ? {} : { activeTab: "compact", userPickedTab: true }) });
      },
      GoBack: () => $.run(navigatePush(WorkbenchRoute.Workflows({ search: {} }))),
      GoReview: () => $.run(reviewRun($.props.runId)),
      GoWorkflow: ({ runId }) => $.run(openRun(runId)),
      SetTab: ({ tab }) => $.evolve({ activeTab: tab, userPickedTab: true }),
      ToggleInputResults: () => $.evolve({ inputResultsExpanded: !$.model.inputResultsExpanded }),
      ToggleRelationships: () => $.evolve({ relationshipsExpanded: !($.model.relationshipsExpanded ?? hasChildRuns(hierarchy)) }),
      SetCategory: ({ category }) => $.evolve({ categoryFilter: category }),
      ToggleFailedOnly: () => $.evolve({ failedOnly: !$.model.failedOnly }),
      ToggleCompactSort: () => $.evolve({ compactSortDesc: !$.model.compactSortDesc }),
      ToggleGroupRow: ({ id }) => {
        const { expandedGroupIds, selectedEntry } = $.model;
        const stillSelected = selectedEntry === id ? null : selectedEntry;
        return $.evolve({ expandedGroupIds: toggled(expandedGroupIds, id), selectedEntry: expandedGroupIds.includes(id) ? stillSelected : id });
      },
      ToggleForgotten: () => $.evolve({ showForgotten: !$.model.showForgotten }),
      ShowEntry: ({ name }) => showEntry(name, { activeTab: "compact", userPickedTab: true }),
      NoteChanged: ({ key, value }) => $.evolve({ notes: { ...$.model.notes, [key]: value } }),
      RewindTo: ({ key, name }) => {
        // A second click must not send the run back twice.
        if ($.model.goingBackTo !== null) return $.model;
        const note = $.model.notes[key]?.trim();
        return $.evolve({ goingBackTo: key }).run(
          ResumeRunCommand.make({ runId: $.props.runId, fromStage: name, invalidateDownstream: true, ...(note ? { note } : {}) }).pipe(
            ends("rewind", `The run goes back to "${name}"`),
          ),
        );
      },
      ToggleCollapseIdle: () => $.evolve({ collapseIdle: !$.model.collapseIdle }),
      EventSearchChanged: ({ value }) => $.evolve({ eventSearch: value }),
      ToggleEventSort: () => $.evolve({ eventSortDesc: !$.model.eventSortDesc }),
      ToggleEventRow: ({ eventId }) => $.evolve({ expandedEventIds: toggled($.model.expandedEventIds, eventId) }),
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
      CloseAgentDrawer: () => drawer({ open: false, dragActive: false }),
      DrawerSelectSession: ({ sessionId }) => drawer({ sessionId, protocolChosen: false }),
      DrawerProtocolChanged: ({ protocol }) => drawer({ protocol, protocolChosen: true }),
      DrawerToggleWorkGroup: ({ groupId }) => drawer({ expandedGroupIds: toggled($.model.drawer.expandedGroupIds, groupId) }),
      DrawerToggleWorkItem: ({ itemId }) => drawer({ expandedItemIds: toggled($.model.drawer.expandedItemIds, itemId) }),
      DrawerResolveApproval: ({ approvalId, decision }) => {
        if (hierarchy === null || $.model.drawer.submitting) return $.model;
        const verdict = ({ approve: "good", reject: "bad", rewind: "rewind" } as const)[decision];
        return drawer({ submitting: true }).run(
          SubmitReviewCommand.make({ runId: $.props.runId, factoryId: hierarchy.run.factory_id, approvalId, verdict }).pipe(ends("send", `Approval ${decision} resolved`)),
        );
      },
      DrawerPromptChanged: ({ value }) => drawer({ prompt: value, error: null }),
      DrawerDragChanged: ({ active }) => drawer({ dragActive: active }),
      DrawerFilesPicked: ({ files }) => {
        if (files.length === 0) return drawer({ dragActive: false });
        return drawer({ uploading: true, dragActive: false, error: null }).run(
          UploadAttachmentsCommand.make({ runId: $.props.runId, files }).pipe(
            answeredBy((why) => DetailMsg.DrawerUploadFailed({ message: why }))((uploaded) => DetailMsg.DrawerFilesUploaded({ uploaded })),
          ),
        );
      },
      DrawerFilesUploaded: ({ uploaded }) => drawer({ uploading: false, attachments: [...$.model.drawer.attachments, ...uploaded] }),
      DrawerUploadFailed: ({ message: errMsg }) => drawer({ uploading: false, error: errMsg }),
      DrawerRemoveAttachment: ({ artifactId }) => drawer({ attachments: $.model.drawer.attachments.filter((a) => a.artifactId !== artifactId) }),
      DrawerSelectForkTurn: ({ turnIndex }) => drawer({ forkFromTurn: turnIndex }),
      DrawerSubmit: ({ mode }) => {
        const d = $.model.drawer;
        if (d.submitting || d.uploading) return $.model;
        if (!d.prompt.trim() && d.attachments.length === 0) {
          return drawer({ error: "Enter steering instructions or attach an image/video first." });
        }
        return drawer({ submitting: true, error: null }).run(
          ResumeRunCommand.make({
            runId: $.props.runId,
            ...(d.stageId ? { fromStage: d.stageId } : {}),
            invalidateDownstream: true,
            mode,
            ...(d.prompt.trim() ? { prompt: d.prompt.trim() } : {}),
            ...(d.attachments.length > 0 ? { attachmentIds: d.attachments.map((a) => a.artifactId) } : {}),
            ...(d.sessionId ? { sessionId: d.sessionId } : {}),
            ...turnProtocolField(d),
            ...(mode === "fork" && d.forkFromTurn !== null ? { forkFromTurn: d.forkFromTurn } : {}),
          }).pipe(
            answeredBy(failed("send"))((res) =>
              DetailMsg.DrawerTurnSent({
                sessionId: res.sessionId ?? d.sessionId,
                message:
                  mode === "fork"
                    ? "Sent to a new branch of the thread. The run carries on from there."
                    : "Sent to the agent. The run carries on from there.",
              }),
            ),
          ),
        );
      },
      OpenSignalModal: () => {
        const entries = hierarchy?.workflowRun?.entries;
        const draft = signalDraftFor($.model.signalModal, entries && entrySignals(entries));
        return $.evolve({ signalModal: { ...draft, open: true, error: null } });
      },
      CloseSignalModal: () => signalModal({ open: false, sending: false, error: null }),
      SignalChanged: ({ state }) => $.evolve({ signalModal: state }),
      SubmitSignal: () => {
        const s = $.model.signalModal;
        const sigName = s.signalName.trim();
        if (!sigName || s.sending) return $;
        return signalModal({ sending: true, error: null }).run(
          SendWorkflowSignalCommand.make({
            runId: $.props.runId,
            signalName: sigName,
            payloadJson: s.payloadJson.trim() || "{}",
            ...(s.note.trim() ? { note: s.note.trim() } : {}),
            wakeRun: s.wakeRun,
          }).pipe(ends("signal", `Delivered signal "${sigName}"`)),
        );
      },
      OpenCustomizeView: () => {
        if (!hierarchy) return $;
        const cur = hierarchy.workflowViewConfig;
        return customizeView({ open: true, draft: cur, metaFieldsText: formatMetaFieldsDraft(cur.customMetadataFields), saving: false });
      },
      CloseCustomizeView: () => customizeView({ open: false, saving: false }),
      CustomizeViewChanged: ({ state }) => $.evolve({ customizeView: state }),
      SaveCustomizeView: () => {
        if (!hierarchy) return $;
        const factoryId = hierarchy.run.factory_id;
        const cur = $.model.customizeView.draft ?? hierarchy.workflowViewConfig;
        const config = { ...cur, factoryId, customMetadataFields: parseMetaFieldsDraft($.model.customizeView.metaFieldsText) };
        return customizeView({ saving: true }).run(
          SaveWorkflowViewCommand.make(config).pipe(ends("view", "Saved workflow detail view layout")),
        );
      },
      AddToBenchmark: () =>
        $.run(
          AddRunToBenchmarkCommand.make({ suiteId: "auto", runId: $.props.runId }).pipe(
            answeredBy(failed("benchmark"))(({ createdNew, suite }) =>
              DetailMsg.ActionSucceeded({ action: "benchmark", message: `${createdNew ? "Added run to" : "Already frozen in"} "${suite.name}" benchmark suite` }),
            ),
          ),
        ),
      ResetCustomizeView: () => {
        if (!hierarchy) return $;
        const factoryId = hierarchy.run.factory_id;
        return customizeView({ saving: true }).run(
          ResetWorkflowViewCommand.make({ factoryId }).pipe(ends("view", "Reset workflow view to default")),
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
      ActionSucceeded: ({ action, message: text }) =>
        $.send(ToastProvider, toast.success({ id: `wf-${text}`, title: text })).evolve(afterAction($.model, action, null)),
      ActionFailed: ({ action, message: text }) =>
        $.send(ToastProvider, toast.error({ id: "wf-err", title: "Workflow action failed", description: text })).evolve(
          afterAction($.model, action, text),
        ),
    });
  },
  view: (h, model) =>
    QueryView(h, h.queries.hierarchy, {
      errorTitle: "Unable to load workflow execution",
      onRetry: DetailMsg.Refresh(),
      render: (data) => {
        // A run is shown by its journal's entries. One from before workflows were code has none, only what it did.
        const { workflowRun } = data;
        const entries = workflowRun?.entries;
        const historyDeleted = data.run.history_pruned_at != null;
        const groups = entries ? [] : buildCompactGroups(data);
        const entryActions: EntryActions<typeof DetailMsg.Type> = {
          runStatus: data.run.status,
          goingBackTo: model.goingBackTo,
          noteOf: (entry) => model.notes[entryKey(entry)] ?? "",
          onNote: (entry, value) => DetailMsg.NoteChanged({ key: entryKey(entry), value }),
          onRewind: (entry) => DetailMsg.RewindTo({ key: entryKey(entry), name: entry.name }),
          onOpenRun: (runId) => DetailMsg.GoWorkflow({ runId }),
          sessionOf: (name) => data.sessions.find((session) => session.stage_id === name)?.session_id ?? null,
          onOpenAgent: (stageId, sessionId) => DetailMsg.OpenAgentDrawer({ stageId, sessionId }),
        };

        const viewCfg = data.workflowViewConfig;
        const allTabs: ReadonlyArray<{ readonly id: WorkflowViewTabId; readonly label: string; readonly count?: number }> = [
          entries
            ? { id: "compact", label: "Entries", count: currentEntries(entries).length }
            : { id: "compact", label: "Activities", count: groups.length },
          { id: "timeline", label: "Timeline" },
          { id: "history", label: "Event History", count: data.events.length },
        ];
        const tabs = allTabs.filter((t) => viewCfg.visibleTabs.includes(t.id));
        const wantedTab = model.userPickedTab ? model.activeTab : viewCfg.defaultTab;
        const effectiveTab: WorkflowViewTabId = tabs.some((tab) => tab.id === wantedTab) ? wantedTab : (tabs[0]?.id ?? "compact");

        const relationshipsExpanded = model.relationshipsExpanded ?? hasChildRuns(data);

        return h.div.class("space-y-3").children(
          WorkflowSummaryHeader(h, {
            data,
            onBack: DetailMsg.GoBack(),
            onRefresh: DetailMsg.Refresh(),
            onOpenReview: DetailMsg.GoReview(),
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

          RunDivergedNotice(h, data.diverged),

          WorkflowDetailTabBar(h, {
            tabs,
            activeTab: effectiveTab,
            showRelationshipsToggle: isSectionShown(viewCfg, "relationships"),
            relationshipsExpanded,
            childCount: data.childrenTree.length,
            onSelectTab: (tab) => DetailMsg.SetTab({ tab }),
            onToggleRelationships: DetailMsg.ToggleRelationships(),
          }),

          isSectionShown(viewCfg, "input_results")
            ? WorkflowInputResultsPanel(h, {
                data,
                expanded: model.inputResultsExpanded,
                onToggle: DetailMsg.ToggleInputResults(),
              })
            : null,

          isSectionShown(viewCfg, "relationships") && (relationshipsExpanded || hasChildRuns(data))
            ? WorkflowRelationshipsPanel(h, {
                data,
                expanded: relationshipsExpanded,
                onToggleExpand: DetailMsg.ToggleRelationships(),
                onOpenWorkflow: (runId) => DetailMsg.GoWorkflow({ runId }),
              })
            : null,

          effectiveTab === "compact"
            ? entries
              ? h.div.class("space-y-3").children(
                  currentEntries(entries).length === 0 ? null : EntryGraph(h, { props: { entries, selected: model.selectedEntry }, onEmit: { Picked: ({ name }) => DetailMsg.ShowEntry({ name }) } }),
                  EntryTable(h, {
                    runId: data.run.id,
                    entries,
                    selected: model.selectedEntry,
                    unfinishedOnly: model.failedOnly,
                    newestFirst: model.compactSortDesc,
                    expandedIds: model.expandedGroupIds,
                    showForgotten: model.showForgotten,
                    actions: entryActions,
                    onToggleUnfinishedOnly: DetailMsg.ToggleFailedOnly(),
                    onToggleSort: DetailMsg.ToggleCompactSort(),
                    onToggleRow: (id) => DetailMsg.ToggleGroupRow({ id }),
                    onToggleForgotten: DetailMsg.ToggleForgotten(),
                  }),
                )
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
              : EventHistoryTable(h, {
                  runId: data.run.id,
                  events: data.events,
                  more: data.moreEvents === true,
                  search: model.eventSearch,
                  sortDesc: model.eventSortDesc,
                  expandedEventIds: model.expandedEventIds,
                  onSearch: (value) => DetailMsg.EventSearchChanged({ value }),
                  onToggleSort: DetailMsg.ToggleEventSort(),
                  onToggleEvent: (eventId) => DetailMsg.ToggleEventRow({ eventId }),
                }),

          AgentSessionDrawer(h, {
            state: model.drawer,
            sessions: data.sessions,
            messages: data.agentThread,
            streamItems: data.streamItems,
            pendingApprovals: data.pendingApprovals,
            readOnly: workflowRun === undefined || historyDeleted,
            readOnlyBecause: historyDeleted ? "The history of this run was deleted, so it cannot be resumed. Queue its input again as a new run." : undefined,
            onClose: DetailMsg.CloseAgentDrawer(),
            onSelectSession: (sessionId) => DetailMsg.DrawerSelectSession({ sessionId }),
            onProtocolChange: (protocol) => DetailMsg.DrawerProtocolChanged({ protocol }),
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
            signals: data.signals,
            entrySignals: entrySignals(entries ?? []),
            onClose: DetailMsg.CloseSignalModal(),
            onChange: (state) => DetailMsg.SignalChanged({ state }),
            onSubmit: DetailMsg.SubmitSignal(),
          }),

          CustomizeWorkflowViewModal(h, {
            factoryId: data.run.factory_id,
            state: model.customizeView,
            currentConfig: viewCfg,
            onClose: DetailMsg.CloseCustomizeView(),
            onChange: (state) => DetailMsg.CustomizeViewChanged({ state }),
            onReset: DetailMsg.ResetCustomizeView(),
            onSave: DetailMsg.SaveCustomizeView(),
          }),
        );
      },
    }),
});
