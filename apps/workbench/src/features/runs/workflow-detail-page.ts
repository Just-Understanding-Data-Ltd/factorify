import { type WorkflowViewTabId, WorkflowViewTabIdSchema } from "@factorify/application/control-plane/schemas";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { AgentConversation } from "@wb/features/runs/components/agent-conversation";
import { LoadProblem, QueryView } from "@wb/components/shared/query-view";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { ChildRuns } from "@wb/features/runs/components/child-runs";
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
import { WorkflowSummaryHeader } from "@wb/features/runs/components/workflow-summary-header";
import { showRow } from "@wb/features/runs/components/history-table";
import { currentEntries, entryKey, entrySignals, isUnfinished } from "@wb/lib/run-entries";
import { describeWaits } from "@wb/features/runs/run-waiting";
import { buildCompactGroups, entryTimelineItems, failedAttempts } from "@wb/features/runs/workflow-history";
import { toggled } from "@wb/lib/utils";
import {
  ResetWorkflowViewCommand,
  ResumeRunCommand,
  SaveWorkflowViewCommand,
  SendWorkflowSignalCommand,
  WorkflowHierarchyQuery,
} from "@wb/features/runs/queries";
import { refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded, whyNotLoaded } from "@wb/lib/results";
import { NullableString, untilAnswered } from "@wb/lib/field-schemas";
import { type DetailAction, DetailMsg } from "@wb/features/runs/workflow-detail-message";
import { navigatePush, openRun, reviewRun, WorkbenchRoute } from "@wb/lib/routes";

const failed = (action: DetailAction) => (message: string) => DetailMsg.ActionFailed({ action, message });
/** How the page hears that an action ended, and what it says once that went well. */
const ends = (action: DetailAction, message: string) => answeredBy(failed(action))(() => DetailMsg.ActionSucceeded({ action, message }));

const DetailModel = Schema.Struct({
  activeTab: WorkflowViewTabIdSchema,
  inputResultsExpanded: Schema.Boolean,
  childRunsOpen: Schema.Boolean,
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
  goingBackTo: untilAnswered(NullableString, null),
  /** The step whose conversation is open, and which one of its conversations. */
  drawer: Schema.NullOr(Schema.Struct({ stageId: Schema.String, sessionId: NullableString })),
  signalModal: SignalModalStateSchema,
  customizeView: CustomizeViewModalStateSchema,
  userPickedTab: Schema.Boolean,
});

/** The page once an action has ended. */
const afterAction = (model: typeof DetailModel.Type, action: DetailAction, error: string | null): Partial<typeof DetailModel.Type> => {
  switch (action) {
    case "rewind": {
      const notes = Object.fromEntries(Object.entries(model.notes).filter(([key]) => error !== null || key !== model.goingBackTo));
      return { goingBackTo: null, notes };
    }
    case "signal":
      return { signalModal: { ...model.signalModal, sending: false, error, ...(error ? {} : { note: "" }) } };
    case "view":
      return { customizeView: { ...model.customizeView, saving: false, error, ...(error ? {} : { open: false }) } };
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
      args: ({ props }) => ({ runId: props.runId }),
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
      childRunsOpen: true,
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
      drawer: $.props.session ? { stageId: $.props.stage ?? "", sessionId: $.props.session } : null,
    };
  },
  head: ({ props, queries }) => [Head.title(`${lastLoaded(queries.hierarchy)?.run.title || props.runId} · Workflows · Factorify`)],
  update: ($, message) => {
    const hierarchy = lastLoaded($.queries.hierarchy);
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
      GoReview: ({ entry }) => $.run(reviewRun($.props.runId, entry)),
      GoWorkflow: ({ runId }) => $.run(openRun(runId)),
      SetTab: ({ tab }) => $.evolve({ activeTab: tab, userPickedTab: true }),
      ToggleInputResults: () => $.evolve({ inputResultsExpanded: !$.model.inputResultsExpanded }),
      ToggleChildRuns: () => $.evolve({ childRunsOpen: !$.model.childRunsOpen }),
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
      OpenAgentDrawer: ({ stageId, sessionId }) => $.evolve({ drawer: { stageId, sessionId } }),
      CloseAgentDrawer: () => $.evolve({ drawer: null }),
      OpenSignalModal: ({ name }) => {
        const entries = hierarchy?.workflowRun?.entries;
        const draft = signalDraftFor($.model.signalModal, entries && entrySignals(entries, hierarchy.pendingApprovals), name);
        return $.evolve({ signalModal: { ...draft, open: true, error: null } });
      },
      CloseSignalModal: () => signalModal({ open: false }),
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
          }).pipe(ends("signal", `Sent the signal "${sigName}"`)),
        );
      },
      OpenCustomizeView: () => {
        if (!hierarchy) return $;
        const cur = hierarchy.workflowViewConfig;
        return customizeView({ open: true, draft: cur, metaFieldsText: formatMetaFieldsDraft(cur.customMetadataFields), error: null });
      },
      CloseCustomizeView: () => customizeView({ open: false }),
      CustomizeViewChanged: ({ state }) => $.evolve({ customizeView: state }),
      SaveCustomizeView: () => {
        if (!hierarchy) return $;
        const factoryId = hierarchy.run.factory_id;
        const cur = $.model.customizeView.draft ?? hierarchy.workflowViewConfig;
        const config = { ...cur, factoryId, customMetadataFields: parseMetaFieldsDraft($.model.customizeView.metaFieldsText) };
        return customizeView({ saving: true, error: null }).run(
          SaveWorkflowViewCommand.make(config).pipe(ends("view", "Saved what this page shows")),
        );
      },
      ResetCustomizeView: () => {
        if (!hierarchy) return $;
        const factoryId = hierarchy.run.factory_id;
        return customizeView({ saving: true, error: null }).run(
          ResetWorkflowViewCommand.make({ factoryId }).pipe(ends("view", "This page shows what it did at first")),
        );
      },
      ActionSucceeded: ({ action, message: text }) =>
        $.send(ToastProvider, toast.success({ id: `wf-${text}`, title: text })).evolve(afterAction($.model, action, null)),
      ActionFailed: ({ action, message: why }) => {
        const after = $.evolve(afterAction($.model, action, why));
        // A form says it itself.
        return action === "rewind" ? after.send(ToastProvider, toast.error({ id: "wf-err", title: "The run did not go back", description: why })) : after;
      },
    });
  },
  view: (h, model) => {
    const latest = h.queries.hierarchy;
    /** What was read last, also when it can't be read again: a message or a remark that is being written stays where it is. */
    const read = AsyncResult.isFailure(latest) ? Option.getOrElse(latest.previousSuccess, () => latest) : latest;
    return QueryView(h, read, {
      errorTitle: "This run can't be shown",
      onRetry: DetailMsg.Refresh(),
      render: (data) => {
        // A run is shown by its journal's entries. One from before workflows were code has none, only what it did.
        const { workflowRun } = data;
        const waits = describeWaits(data);
        const entries = workflowRun?.entries;
        const groups = entries ? [] : buildCompactGroups(data);
        const entryActions: EntryActions<typeof DetailMsg.Type> = {
          runStatus: data.run.status,
          goingBackTo: model.goingBackTo,
          noteOf: (entry) => model.notes[entryKey(entry)] ?? "",
          onNote: (entry, value) => DetailMsg.NoteChanged({ key: entryKey(entry), value }),
          onRewind: (entry) => DetailMsg.RewindTo({ key: entryKey(entry), name: entry.name }),
          onOpenRun: (runId) => DetailMsg.GoWorkflow({ runId }),
          onReview: (entry) => (waits.reviews.includes(entry) ? DetailMsg.GoReview({ entry: entry.name }) : null),
          sessionOf: (name) => data.sessions.find((session) => session.stage_id === name)?.session_id ?? null,
          onOpenAgent: (stageId, sessionId) => DetailMsg.OpenAgentDrawer({ stageId, sessionId }),
        };

        const viewCfg = data.workflowViewConfig;
        const allTabs: ReadonlyArray<{ readonly id: WorkflowViewTabId; readonly label: string; readonly count?: number }> = [
          entries
            ? { id: "compact", label: "Entries", count: currentEntries(entries).length }
            : { id: "compact", label: "Activities", count: groups.length },
          { id: "timeline", label: "Timeline" },
          { id: "history", label: "Events", count: data.events.length },
        ];
        const tabs = allTabs.filter((t) => viewCfg.visibleTabs.includes(t.id));
        const wantedTab = model.userPickedTab ? model.activeTab : viewCfg.defaultTab;
        const effectiveTab: WorkflowViewTabId = tabs.some((tab) => tab.id === wantedTab) ? wantedTab : (tabs[0]?.id ?? "compact");

        return h.div.class("space-y-3").children(
          AsyncResult.isFailure(latest) ? LoadProblem(h, { title: "This may be out of date", why: whyNotLoaded(latest), onRetry: DetailMsg.Refresh() }) : null,

          WorkflowSummaryHeader(h, {
            data,
            onBack: DetailMsg.GoBack(),
            onRefresh: DetailMsg.Refresh(),
            onOpenReview: waits.reviews.length === 0 ? DetailMsg.GoReview({}) : null,
            onSelectBreadcrumb: (runId) => DetailMsg.GoWorkflow({ runId }),
            onOpenAgentDrawer: (stageId, sessionId) => DetailMsg.OpenAgentDrawer({ stageId, sessionId }),
            onOpenSignalModal: DetailMsg.OpenSignalModal({}),
            onOpenCustomizeView: DetailMsg.OpenCustomizeView(),
            viewConfig: viewCfg,
          }),

          RunWaitsPanel(h, {
            runId: data.run.id,
            waits,
            onOpenRun: (runId) => DetailMsg.GoWorkflow({ runId }),
            onSendSignal: (name) => DetailMsg.OpenSignalModal({ name }),
          }),

          RunDivergedNotice(h, data.diverged),

          isSectionShown(viewCfg, "input_results")
            ? WorkflowInputResultsPanel(h, {
                data,
                expanded: model.inputResultsExpanded,
                onToggle: DetailMsg.ToggleInputResults(),
              })
            : null,

          isSectionShown(viewCfg, "relationships")
            ? ChildRuns(h, {
                tree: data.childrenTree,
                open: model.childRunsOpen,
                onToggle: DetailMsg.ToggleChildRuns(),
                onOpenRun: (runId) => DetailMsg.GoWorkflow({ runId }),
              })
            : null,

          WorkflowDetailTabBar(h, {
            tabs,
            activeTab: effectiveTab,
            onSelectTab: (tab) => DetailMsg.SetTab({ tab }),
          }),

          effectiveTab === "compact"
            ? entries
              ? h.div.class("space-y-3").children(
                  currentEntries(entries).length === 0 ? null : EntryGraph(h, { props: { entries, selected: model.selectedEntry }, onEmit: { Picked: ({ name }) => DetailMsg.ShowEntry({ name }) } }),
                  EntryTable(h, {
                    runId: data.run.id,
                    entries,
                    failedAttempts: failedAttempts(data.activities),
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

          model.drawer === null
            ? null
            : AgentConversation(h, { props: { runId: data.run.id, ...model.drawer }, onEmit: { Closed: () => DetailMsg.CloseAgentDrawer() } }),

          SendSignalModal(h, {
            state: model.signalModal,
            signals: data.signals,
            entrySignals: entrySignals(entries ?? [], data.pendingApprovals),
            onClose: DetailMsg.CloseSignalModal(),
            onChange: (state) => DetailMsg.SignalChanged({ state }),
            onSubmit: DetailMsg.SubmitSignal(),
          }),

          CustomizeWorkflowViewModal(h, {
            factoryName: data.factoryName ?? data.run.factory_id,
            state: model.customizeView,
            currentConfig: viewCfg,
            onClose: DetailMsg.CloseCustomizeView(),
            onChange: (state) => DetailMsg.CustomizeViewChanged({ state }),
            onReset: DetailMsg.ResetCustomizeView(),
            onSave: DetailMsg.SaveCustomizeView(),
          }),
        );
      },
    });
  },
});
