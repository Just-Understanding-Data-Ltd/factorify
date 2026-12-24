/**
 * A conversation with an agent, from its first message to the newest. It opens at the end and stays there while more
 * comes in, for as long as the reader does, and it draws only what can be seen.
 */
import { Effect, Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { VirtualList, VirtualListScrollTarget } from "effect/ui/kit";
import { MarkdownText } from "@wb/components/shared/markdown";
import { Button } from "@wb/components/ui/button";
import { Skeleton } from "@wb/components/ui/skeleton";
import { AgentAnswer, PersonMessage, StepPrompt } from "@wb/features/runs/components/thread-message";
import { Compacted, Note, Thinking, TurnError, TurnTime, Work } from "@wb/features/runs/components/thread-work";
import { conversationArgs, ConversationQuery } from "@wb/features/runs/queries";
import { type ThreadRow, threadRows } from "@wb/features/runs/thread-rows";
import { clock } from "@wb/lib/clock";
import { Icon } from "@wb/lib/icon";
import { AlertCircleIcon, ChevronDownIcon, RefreshCcwIcon } from "@wb/lib/icons";
import { refresh } from "@wb/lib/queries";
import { lastLoaded, whyNotLoaded } from "@wb/lib/results";
import { toggled } from "@wb/lib/utils";

/** An answer after which a copy of the conversation goes its own way, and when it was given. */
const CopyPoint = { sessionId: Schema.String, turnIndex: Schema.Number, at: Schema.String };

const Message = UiSchema.TaggedEnum({
  Toggled: { key: Schema.String },
  Settled: {},
  Scrolled: { atEnd: Schema.Boolean },
  WentToEnd: {},
  Ticked: { now: Schema.Number },
  AskedToCopy: CopyPoint,
  Retried: {},
});

export const AgentThreadEvents = UiSchema.TaggedEnum({ AskedToCopy: CopyPoint });

/** The list needs a moment to draw what a person opened or closed. */
const settles = Subscription.make("workbench/ThreadSettles", Stream.fromEffect(Effect.sleep("300 millis")).pipe(Stream.map(() => Message.Settled())));

const LANE = "mx-auto w-full max-w-[46rem]";

export const AgentThread = Html.component({
  name: "AgentThread",
  props: Schema.Struct({
    runId: Schema.String,
    sessionId: Schema.NullOr(Schema.String),
    stageId: Schema.String,
    /** What the agent is called. */
    agent: Schema.String,
    /** An agent works on it right now. */
    isLive: Schema.Boolean,
    /** What an empty thread says. */
    empty: Schema.String,
    /** A person can go on from an answer in a copy. */
    canCopy: Schema.Boolean,
    /** A person sent a message from beside it, and is taken to where that comes in. */
    hasSent: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** The turns, groups, steps and messages that a person opened or closed. */
    toggled: Schema.Array(Schema.String),
    /** Something is being opened or closed. The thread does not follow its end then, or it would push that out of view. */
    isSettling: Schema.Boolean,
    atEnd: Schema.Boolean,
    /** How often a person asked to be taken to the end. */
    jumps: Schema.Number,
    now: Schema.NullOr(Schema.Number),
  }),
  message: Message,
  events: AgentThreadEvents,
  queries: {
    conversation: {
      query: ConversationQuery,
      args: ({ props }) => conversationArgs(props),
    },
  },
}).make({
  init: () => ({ toggled: [], isSettling: false, atEnd: true, jumps: 0, now: null }),
  subscriptions: ({ props, model }) => [...(props.isLive ? [clock("workbench/ThreadClock", "1 second", (now) => Message.Ticked({ now }))] : []), ...(model.isSettling ? [settles] : [])],
  update: {
    Toggled: ($, { key }) => $.evolve({ toggled: toggled($.model.toggled, key), isSettling: true }),
    Settled: ($) => $.evolve({ isSettling: false }),
    Scrolled: ($, { atEnd }) => $.evolve({ atEnd }),
    WentToEnd: ($) => $.evolve({ jumps: $.model.jumps + 1 }),
    Ticked: ($, { now }) => $.evolve({ now }),
    AskedToCopy: ($, point) => $.emit(AgentThreadEvents.AskedToCopy({ sessionId: point.sessionId, turnIndex: point.turnIndex, at: point.at })),
    Retried: ($) => $.run(refresh("conversation")),
  },
  view: (h, model) => {
    const { agent, canCopy, empty, hasSent, isLive } = h.props;
    const conversation = lastLoaded(h.queries.conversation);
    const why = whyNotLoaded(h.queries.conversation);

    const retry = () =>
      Button(h, { variant: "outline", size: "sm" }).on("click", () => Message.Retried()).children(Icon(h, RefreshCcwIcon), "Try again");

    if (conversation === null) {
      if (why === null) {
        return h.div.class("flex-1 overflow-hidden px-4 py-5").attrs({ role: "status", "aria-label": "Loading the conversation" }).children(
          h.div.class(`${LANE} space-y-5`).children(
            Skeleton(h, { class: "ml-auto h-16 w-3/5 rounded-2xl" }),
            Skeleton(h, { class: "h-4 w-40" }),
            h.div.class("space-y-2.5").children(Skeleton(h, { class: "h-4 w-full" }), Skeleton(h, { class: "h-4 w-11/12" }), Skeleton(h, { class: "h-4 w-2/3" })),
          ),
        );
      }
      return h.div.class("flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center").attr("role", "alert").children(
        Icon(h, AlertCircleIcon, { class: "size-5 text-destructive" }),
        h.div.children(h.p.class("text-sm font-medium").children("The conversation could not be loaded"), h.p.class("mt-1 text-sm text-muted-foreground").children(why)),
        retry(),
      );
    }

    const rows = threadRows(conversation, { isLive, toggled: model.toggled });
    if (rows.length === 0) {
      return h.div.class("flex flex-1 flex-col items-center justify-center px-6 text-center").children(
        h.p.class("text-sm font-medium").children("Nothing said yet"),
        h.p.class("mt-1 max-w-sm text-sm text-muted-foreground").children(empty),
      );
    }

    // Following the end is not enough. The composer and an answered review give their room back as the message comes in, which
    // moves the thread, and the list may take that for a reader who scrolled away.
    const sent = hasSent ? rows.filter((row) => row.kind === "question" && row.byPerson).length : 0;

    const isOpen = (key: string) => model.toggled.includes(key);
    const toggle = (key: string) => Message.Toggled({ key });
    const drawn = (row: ThreadRow) => {
      switch (row.kind) {
        case "question":
          return (row.byPerson ? PersonMessage : StepPrompt)(h, { message: row.message, open: isOpen(row.key), onToggle: () => toggle(row.key) });
        case "turn":
          return TurnTime(h, { ...row, now: model.now, onToggle: () => toggle(row.key) });
        case "work":
          return Work(h, { id: row.key, steps: row.steps, work: { isOpen, toggle } });
        case "text":
          return h.div.class("min-w-0 px-1 pt-0.5 pb-3").children(MarkdownText(h, { id: row.key, text: row.text, live: row.live }));
        case "thinking":
          return Thinking(h);
        case "answer": {
          // In a copy it may be an answer from the conversation that it is a copy of.
          const { session_id: from, turn_index: turnIndex, created_at: at } = row.message;
          return AgentAnswer(h, { message: row.message, agent, onCopyFrom: canCopy ? () => Message.AskedToCopy({ sessionId: from, turnIndex, at }) : undefined });
        }
        case "error":
          return TurnError(h, row);
        case "compacted":
          return Compacted(h);
        case "note":
          return Note(h, row.text);
      }
    };

    return h.div.class("relative flex min-h-0 flex-1 flex-col").children(
      VirtualList(h, {
        props: {
          keys: rows.map(({ key }) => key),
          itemSize: 48,
          overscan: 6,
          initialCount: 40,
          followEnd: model.isSettling ? false : { threshold: 24, behavior: "smooth" },
          scrollTo: { target: VirtualListScrollTarget.End(), id: model.jumps + sent, behavior: model.jumps === 0 ? "instant" : "smooth" },
        },
        onEmit: { Scrolled: ({ atEnd }) => Message.Scrolled({ atEnd }) },
        view: (list) =>
          list
            .viewport(h.div.attrs({ role: "region", "aria-label": "Conversation" }).class("min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-4 [mask-image:linear-gradient(to_top,transparent,black_1rem)] [scrollbar-gutter:stable_both-edges] [scrollbar-width:thin] outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"))
            .children(
              list.list(h.ul.class(LANE)).children(
                list.items.map((index) => {
                  const row = rows[index];
                  return row === undefined ? null : list.item({ element: h.li.key(row.key).attr("data-thread-row", row.kind), index }).children(drawn(row));
                }),
              ),
            ),
      }),
      model.atEnd
        ? null
        : h.div.class("pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center pb-3").children(
            Button(h, { variant: "outline", size: "sm", class: "pointer-events-auto rounded-full bg-card/90 px-3 text-foreground/90 shadow-lg backdrop-blur-sm dark:bg-card/90 dark:hover:bg-accent" })
              .on("click", () => Message.WentToEnd())
              .children(Icon(h, ChevronDownIcon), "Scroll to end"),
          ),
      why === null
        ? null
        : h.div.class("flex items-center justify-center gap-3 border-t border-border/60 px-4 py-2 text-sm text-muted-foreground").attr("role", "alert").children(`What is new could not be loaded: ${why}`, retry()),
    );
  },
});
