/** A conversation of a run with one of its agents, over the page of the run: who it is with, what was said and done, and where a person answers. */
import { isTerminalRunStatus } from "@factorify/application/control-plane/schemas";
import { Schedule, Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Dialog } from "effect/ui/kit";
import { CopyButton } from "@wb/components/shared/copy-button";
import { PageLink } from "@wb/components/shared/page-link";
import { Button } from "@wb/components/ui/button";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { ProvidersListQuery } from "@wb/features/providers/queries";
import { SubmitReviewCommand } from "@wb/features/review/queries";
import { DraftSchema, lookedAfter, whyClosed } from "@wb/features/runs/agent-turn";
import { AgentThread } from "@wb/features/runs/components/agent-thread";
import { ClosedConversation, ConversationComposer } from "@wb/features/runs/components/conversation-composer";
import { ConversationMenu, ConversationTitle } from "@wb/features/runs/components/conversation-head";
import { PendingReview, Verdict } from "@wb/features/runs/components/conversation-review";
import { contextUsage } from "@wb/features/runs/context-usage";
import { conversationArgs, ConversationQuery, WorkflowHierarchyQuery } from "@wb/features/runs/queries";
import { agentInWords, agentName, agentsAsked, conversationAt, conversationsOf, conversationState, type ConversationState } from "@wb/lib/conversations";
import { Busy } from "@wb/lib/field-schemas";
import { Icon } from "@wb/lib/icon";
import { XIcon } from "@wb/lib/icons";
import { refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import { factoryPage, navigatePush, WorkbenchRoute } from "@wb/lib/routes";
import { VERDICT_WORDS } from "@wb/lib/run-status";
import type { WorkflowHierarchyData } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";

const Message = UiSchema.TaggedEnum({
  Ticked: {},
  MenuMoved: { open: Schema.Boolean },
  PickedConversation: { sessionId: Schema.String },
  AskedToCopy: { sessionId: Schema.String, turnIndex: Schema.Number, at: Schema.String },
  CopyChanged: { copy: DraftSchema.fields.copy },
  DraftChanged: { isBlank: Schema.Boolean },
  Sent: { sessionId: Schema.NullOr(Schema.String) },
  Decided: { approvalId: Schema.String, verdict: Verdict },
  Told: { verdict: Verdict },
  NotTold: { why: Schema.String },
  WentTo: { route: WorkbenchRoute },
  /** `byButton` is a press on the button that closes it, and not Escape or a press beside it. */
  AskedToClose: { byButton: Schema.Boolean },
  Settled: { open: Schema.Boolean },
});

export const AgentConversationEvents = UiSchema.TaggedEnum({ Closed: {} });

/** What an agent says and does comes in by itself. This also hears of a run that moved on while nobody was told. */
const looksAgain = Subscription.make("workbench/ConversationLooksAgain", Stream.fromSchedule(Schedule.spaced("3 seconds")).pipe(Stream.map(() => Message.Ticked())));

/** Who answers in a new conversation when nobody says otherwise, as on the control plane. */
const USUAL_PROTOCOL = "claude-agent-rpc";

const emptyThread = (state: ConversationState | null): string => {
  switch (state) {
    case null:
      return "What an agent says and does for this step appears here.";
    case "working":
      return "The agent has just begun. What it says and does appears here as it happens.";
    case "waiting":
      return "The agent begins as soon as a worker takes the run.";
    default:
      return "The agent ended before it said or did anything.";
  }
};

const Props = Schema.Struct({
  runId: Schema.String,
  stageId: Schema.String,
  /** The conversation to begin with. Without one it is the newest of the step. */
  sessionId: Schema.NullOr(Schema.String),
});
const Model = Schema.Struct({
  isOpen: Schema.Boolean,
  isMenuOpen: Schema.Boolean,
  /** The conversation that a person went on to. */
  picked: Schema.NullOr(Schema.String),
  copy: DraftSchema.fields.copy,
  hasDraft: Schema.Boolean,
  hasSent: Schema.Boolean,
  /** It was asked to close over a message that is not sent. */
  isWarned: Schema.Boolean,
  isDeciding: Busy,
});

/** The conversation that is shown, among all of the run's. */
const shown = ({ props, model }: { readonly props: typeof Props.Type; readonly model: typeof Model.Type }, { sessions }: Pick<WorkflowHierarchyData, "sessions">) => {
  const conversations = conversationsOf(sessions);
  const conversation = conversationAt(conversations, { sessionId: model.picked ?? props.sessionId, stageId: props.stageId });
  return { conversations, conversation, place: { runId: props.runId, sessionId: conversation?.session.session_id ?? null, stageId: conversation?.step || props.stageId } };
};

export const AgentConversation = Html.component({
  name: "AgentConversation",
  props: Props,
  model: Model,
  message: Message,
  events: AgentConversationEvents,
  queries: {
    run: { query: WorkflowHierarchyQuery, args: ({ props }) => ({ runId: props.runId }) },
    providers: { query: ProvidersListQuery, args: () => ({}) },
    conversation: {
      query: ConversationQuery,
      args: ({ props, model, queries }) => {
        const data = lastLoaded(queries.run);
        return data === null ? undefined : conversationArgs(shown({ props, model }, data).place);
      },
    },
  },
}).make({
  init: () => ({ isOpen: true, isMenuOpen: false, picked: null, copy: null, hasDraft: false, hasSent: false, isWarned: false, isDeciding: false }),
  subscriptions: ({ queries }) => {
    const data = lastLoaded(queries.run);
    return data !== null && isTerminalRunStatus(data.run.status) ? [] : [looksAgain];
  },
  update: ($, message) =>
    Message.match(message, {
      Ticked: () => $.run(refresh("run-detail")),
      MenuMoved: ({ open }) => $.evolve({ isMenuOpen: open }),
      PickedConversation: ({ sessionId }) => $.evolve({ picked: sessionId, copy: null }),
      AskedToCopy: ({ sessionId, turnIndex, at }) => $.evolve({ copy: { sessionId, after: { turnIndex, at } } }),
      CopyChanged: ({ copy }) => $.evolve({ copy }),
      DraftChanged: ({ isBlank }) => $.evolve({ hasDraft: !isBlank, isWarned: false }),
      Sent: ({ sessionId }) => $.evolve({ picked: sessionId ?? $.model.picked, copy: null, hasSent: true }),
      Decided: ({ approvalId, verdict }) => {
        const data = lastLoaded($.queries.run);
        if (data === null || $.model.isDeciding) return $.model;
        return $.evolve({ isDeciding: true }).run(
          SubmitReviewCommand.make({ runId: $.props.runId, factoryId: data.run.factory_id, approvalId, verdict }).pipe(
            answeredBy((why) => Message.NotTold({ why }))(() => Message.Told({ verdict })),
          ),
        );
      },
      Told: ({ verdict }) => $.send(ToastProvider, toast.success({ id: "conversation-review", title: sentence(VERDICT_WORDS[verdict]) })).evolve({ isDeciding: false }),
      NotTold: ({ why }) => $.send(ToastProvider, toast.error({ id: "conversation-review", title: "The review was not taken", description: why })).evolve({ isDeciding: false }),
      WentTo: ({ route }) => $.run(navigatePush(route)),
      AskedToClose: ({ byButton }) => (byButton || !$.model.hasDraft || $.model.isWarned ? $.evolve({ isOpen: false }) : $.evolve({ isWarned: true })),
      Settled: ({ open }) => (open ? $.model : $.emit(AgentConversationEvents.Closed())),
    }),
  view: (h, model) => {
    const data = lastLoaded(h.queries.run);
    if (data === null) return h.div;
    const { run, workflowRun, pendingApprovals } = data;
    const { conversations, conversation, place } = shown({ props: h.props, model }, data);
    const session = conversation?.session ?? null;
    const state = session === null ? null : conversationState(session, run.status);
    const why = whyClosed(run, workflowRun === undefined);
    const supervised = lookedAfter(run);
    const did = lastLoaded(h.queries.conversation);
    // A copy begins with what was said before it, but how much its agent has in mind is its own.
    const contextUse = did === null ? null : contextUsage(did.items.filter(({ session_id }) => session === null || session_id === session.session_id));

    return Dialog(h, {
      props: { open: model.isOpen },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: ({ reason }) => Message.AskedToClose({ byButton: reason === "close-press" }),
        Settled: ({ open }) => Message.Settled({ open }),
      },
      view: (dialog) =>
        h.div.children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class("fixed inset-0 bg-black/60 transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0")),
            dialog
              .popup(
                h.div.class(
                  "fixed inset-y-0 right-0 flex w-full max-w-[54rem] flex-col overscroll-contain border-border bg-background sm:border-l text-foreground shadow-2xl outline-none transition-transform duration-200 ease-out data-ending-style:translate-x-full data-starting-style:translate-x-full motion-reduce:transition-none",
                ),
              )
              .attr("data-agent-conversation", place.sessionId ?? "")
              .children(
                h.div.class("flex shrink-0 items-center gap-1 border-b border-border/60 py-3 pr-3 pl-4").children(
                  ConversationTitle(h, {
                    conversation,
                    runStatus: run.status,
                    step: place.stageId,
                    agent: session === null ? "No agent has worked on this step yet" : agentInWords(session, agentsAsked(workflowRun?.entries ?? [], session), lastLoaded(h.queries.providers) ?? []),
                    // It takes the focus, so that a screen reader says who this is and no button looks pressed.
                    heading: (...words) => dialog.title(dialog.initialFocus(h.h2.attr("tabindex", "-1").class("min-w-0 truncate text-sm font-medium outline-none"))).children(...words),
                  }),
                  conversations.length < 2
                    ? null
                    : ConversationMenu(h, {
                        conversations,
                        currentId: place.sessionId,
                        runStatus: run.status,
                        open: model.isMenuOpen,
                        onOpen: (open) => Message.MenuMoved({ open }),
                        onPick: (sessionId) => Message.PickedConversation({ sessionId }),
                      }),
                  session?.native_session_id
                    ? CopyButton(h, { props: { text: session.native_session_id, label: `Copy the id of this conversation in ${agentName(session)}`, class: "size-7" } })
                    : null,
                  dialog.close(Button(h, { variant: "ghost", size: "icon-sm", class: "text-muted-foreground" })).attr("aria-label", "Close").children(Icon(h, XIcon)),
                ),

                AgentThread(h, {
                  key: place.sessionId ?? `step:${place.stageId}`,
                  props: { ...place, agent: session === null ? "Agent" : agentName(session), isLive: state === "working", empty: emptyThread(state), canCopy: why === null, hasSent: model.hasSent },
                  onEmit: { AskedToCopy: ({ sessionId, turnIndex, at }) => Message.AskedToCopy({ sessionId, turnIndex, at }) },
                }),

                h.div.class("shrink-0 space-y-2 px-4 pt-1 pb-4").children(
                  pendingApprovals.map((approval) => PendingReview(h, { approval, isBusy: model.isDeciding, onDecide: (verdict) => Message.Decided({ approvalId: approval.id, verdict }) })),
                  model.isWarned
                    ? h.p.class("mx-auto w-full max-w-[46rem] px-1 text-sm text-amber-300").attr("role", "alert").children("Your message is not sent yet. Close again to throw it away.")
                    : null,
                  why === null
                    ? ConversationComposer(h, {
                        props: { ...place, protocol: session?.protocol ?? USUAL_PROTOCOL, isRunning: run.status === "running", copy: model.copy, contextUse },
                        onEmit: {
                          CopyChanged: ({ copy }) => Message.CopyChanged({ copy }),
                          DraftChanged: ({ isBlank }) => Message.DraftChanged({ isBlank }),
                          Sent: ({ sessionId }) => Message.Sent({ sessionId }),
                        },
                      })
                    : ClosedConversation(h, {
                        why,
                        elsewhere: supervised !== null && PageLink(h, factoryPage(supervised), (route) => Message.WentTo({ route })).class("shrink-0 text-foreground").children("Open its factory"),
                        contextUse,
                      }),
                ),
              ),
          ),
        ),
    });
  },
});
