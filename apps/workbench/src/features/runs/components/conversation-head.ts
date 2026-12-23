/** Who talks in a conversation, for which step and how it stands, with a menu of the run's other conversations. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Menu } from "effect/ui/kit";
import { StateMark } from "@wb/components/shared/conversation-marks";
import { ProviderLogo, ProviderTile } from "@wb/components/shared/provider-logo";
import { Button } from "@wb/components/ui/button";
import { agentName, conversationState, type NamedConversation } from "@wb/lib/conversations";
import { fmtDateTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { CheckIcon, ChevronsUpDownIcon } from "@wb/lib/icons";

const titleOf = ({ step, name }: NamedConversation): string => (name === "" ? step : `${step}, ${name}`);

/** The run's conversations by their steps and names. It is only there when the run has several. */
export const ConversationMenu = <Msg>(
  h: Html.H<Msg>,
  { conversations, currentId, runStatus, open, onOpen, onPick }: {
    readonly conversations: ReadonlyArray<NamedConversation>;
    readonly currentId: string | null;
    readonly runStatus: string;
    readonly open: boolean;
    readonly onOpen: (open: boolean) => Msg;
    readonly onPick: (sessionId: string) => Msg;
  },
) =>
  Menu(h, {
    props: {
      open,
      items: conversations.map((conversation) => ({ value: conversation.session.session_id, label: titleOf(conversation), checked: conversation.session.session_id === currentId })),
      align: "end",
      sideOffset: 6,
      collisionPadding: 8,
    },
    onEmit: {
      Picked: ({ value }) => onPick(value),
      RequestedOpen: () => onOpen(true),
      RequestedClose: () => onOpen(false),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.div.class("shrink-0").children(
        menu
          .trigger({ element: Button(h, { variant: "ghost", size: "sm", class: "text-muted-foreground" }) })
          .attr("aria-label", `All ${conversations.length} conversations of this run`)
          .children(h.span.class("max-sm:hidden").children(`${conversations.length} conversations`), h.span.class("tabular-nums sm:hidden").children(String(conversations.length)), Icon(h, ChevronsUpDownIcon, { class: "size-3.5" })),
        menu.positioner(h.div.class("m-0 overflow-visible border-0 bg-transparent p-0 text-foreground")).children(
          menu
            .popup(h.div.class("max-h-[min(28rem,var(--available-height))] w-88 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-1 shadow-xl outline-none"))
            .attr("aria-label", "Conversations of this run")
            .children(
              menu.radioGroup(h.div).children(
                conversations.map(({ session, step, name }) => {
                  const value = session.session_id;
                  return menu
                    .radioItem({
                      element: h.div.key(value).class("flex cursor-default items-center gap-2.5 rounded-lg py-1.5 pr-2.5 pl-2 text-sm outline-none select-none data-highlighted:bg-accent"),
                      value,
                      closeOnClick: true,
                    })
                    .attr("title", `${agentName(session)}, began ${fmtDateTime(session.created_at)}`)
                    .children(
                      h.span.class("flex size-4 shrink-0 items-center justify-center").children(menu.radioItemIndicator({ element: h.span, value })?.children(Icon(h, CheckIcon, { class: "size-3.5" }))),
                      ProviderLogo(h, session),
                      h.span.class("min-w-0 flex-1 truncate").children(step, name === "" ? null : h.span.class("text-muted-foreground").children(` ${name}`)),
                      StateMark(h, conversationState(session, runStatus)),
                    );
                }),
              ),
            ),
        ),
      ),
  });

/** The agent's mark beside the words about it: the step that it works for and how it stands, over who it is. */
export const ConversationTitle = <Msg>(
  h: Html.H<Msg>,
  { conversation, runStatus, step, agent, heading }: {
    readonly conversation: NamedConversation | null;
    readonly runStatus: string;
    /** The step whose conversation was asked for, which may have none. */
    readonly step: string;
    readonly agent: string;
    /** Draws the title of the drawer, which its words are the name of. */
    readonly heading: (...words: View.Children<Msg, never>) => View.Content<Msg>;
  },
) =>
  h.div.class("flex min-w-0 flex-1 items-center gap-3").children(
    conversation === null ? null : ProviderTile(h, conversation.session),
    h.div.class("min-w-0 flex-1").children(
      h.div.class("flex min-w-0 flex-wrap items-center gap-x-2.5").children(
        heading(step || "Conversation", conversation === null || conversation.name === "" ? null : h.span.class("font-normal text-muted-foreground").children(` ${conversation.name}`)),
        conversation === null ? null : StateMark(h, conversationState(conversation.session, runStatus)),
      ),
      h.p.class("mt-0.5 text-xs text-muted-foreground wrap-anywhere sm:truncate").children(agent),
    ),
  );
