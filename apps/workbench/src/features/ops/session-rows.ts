/** The rows of the page of agent sessions: what each says of its conversation. */
import { infoForProtocol } from "@factorify/provider-registry/catalog";
import type { Html } from "effect/ui/html";
import { ContextMeter, StateMark } from "@wb/components/shared/conversation-marks";
import { CopyIdButton } from "@wb/components/shared/copyable-id";
import { ProviderTile } from "@wb/components/shared/provider-logo";
import { FromNow } from "@wb/components/shared/when";
import type { DataTableColumn } from "@wb/components/ui/data-table";
import { agentName, contextOf, type ConversationState, conversationState, STATE_WORDS } from "@wb/lib/conversations";
import { fmtDuration } from "@wb/lib/format";
import { conversationHref, plainClick, runHref } from "@wb/lib/routes";
import { workedMs } from "@wb/lib/run-status";
import type { ListedSessionRow } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const LINK = "rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring";
const STATES = Object.keys(STATE_WORDS);

const stateOf = (session: ListedSessionRow): ConversationState => conversationState(session, session.run_status ?? "");

/** The step that asked, or the agent where no step did. */
const nameOf = (session: ListedSessionRow): string => session.stage_id ?? agentName(session);

/** Who answers, and with which account when that is not the agent's usual one. */
const agentOf = (session: ListedSessionRow): string => {
  const { protocol, provider_id: account } = session;
  return account === "" || account === infoForProtocol(protocol)?.id ? agentName(session) : `${agentName(session)}, ${account}`;
};

const contextUse = ({ used_tokens: used = null, max_tokens: most = null }: ListedSessionRow) => contextOf(used, most);

/** An answer that is under way counts up to `now`, unless nobody works on it any more. */
const timeTaken = (session: ListedSessionRow, now: number | null): number | null =>
  workedMs(now !== null && stateOf(session) === "working" ? session : { worked_ms: session.worked_ms ?? null }, now ?? 0);

/** What a search looks in. */
export const sessionWords = (session: ListedSessionRow): ReadonlyArray<string | null | undefined> => [
  session.stage_id, session.run_title, session.run_id, session.session_id, agentOf(session), session.protocol, STATE_WORDS[stateOf(session)],
];

export const sessionColumns = <Msg>(
  h: Html.H<Msg>,
  { now, onOpen, onOpenRun }: { readonly now: number | null; readonly onOpen: (session: ListedSessionRow) => Msg; readonly onOpenRun: (runId: string) => Msg },
): ReadonlyArray<DataTableColumn<ListedSessionRow, Msg>> => [
  {
    id: "session",
    header: "Session",
    sortValue: nameOf,
    render: (session) => {
      const { parent_session_id: parentId, protocol, provider_id: account, run_id: runId, session_id: sessionId, stage_id: stageId } = session;
      const name = h.span.class("text-[13px] font-medium text-foreground").children(nameOf(session));
      return h.div.class("flex items-center gap-3").children(
        ProviderTile(h, { protocol, name: account }),
        h.div.class("min-w-0").children(
          runId === null
            ? name
            : h.a.attr("href", conversationHref({ runId, stageId, sessionId })).class(LINK).on("click", plainClick(onOpen(session)), { preventDefault: true }).children(name),
          h.span.class("whitespace-nowrap").children(
            parentId === null ? null : h.span.class("text-muted-foreground").attr("title", "It began as a copy of another conversation").children(" Copy"),
            CopyIdButton(h, sessionId, "-my-1 ml-0.5 align-middle opacity-60 hover:opacity-100 focus-visible:opacity-100"),
          ),
          stageId === null ? null : h.div.class("whitespace-nowrap text-muted-foreground").children(agentOf(session)),
        ),
      );
    },
  },
  {
    id: "run",
    header: "Run",
    long: true,
    sortValue: (session) => session.run_title ?? session.run_id,
    render: ({ run_id: runId, run_title: title }) =>
      runId === null
        ? null
        : h.a.attr("href", runHref(runId)).class(cn(LINK, "text-foreground/80 hover:text-foreground")).on("click", plainClick(onOpenRun(runId)), { preventDefault: true }).children(title || runId),
  },
  { id: "state", header: "State", sortValue: (session) => STATES.indexOf(stateOf(session)), render: (session) => StateMark(h, stateOf(session)) },
  {
    id: "took",
    header: "Time taken",
    align: "right",
    sortValue: (session) => timeTaken(session, now),
    render: (session) => {
      const took = timeTaken(session, now);
      return took === null ? null : h.div.attr("title", "How long the agent worked on its answers").children(fmtDuration(took), stateOf(session) === "working" ? " so far" : null);
    },
  },
  {
    id: "context",
    header: "Context used",
    sortValue: (session) => contextUse(session)?.percent,
    render: (session) => {
      const use = contextUse(session);
      return use === null ? null : ContextMeter(h, use, { key: session.session_id });
    },
  },
  { id: "used", header: "Last used", sortValue: (session) => session.updated_at, cellClass: "text-muted-foreground", render: (session) => FromNow(h, session.updated_at, now) },
];
