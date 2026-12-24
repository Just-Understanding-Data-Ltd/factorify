/** The supervisor of a factory: what it does or when it looks next, how to have it look, end it or keep it away, and what it found before. */
import { standingSessionId } from "@factorify/sdk/protocol";
import type { Html } from "effect/ui/html";
import { Folded } from "@wb/components/shared/folded";
import { PageLink } from "@wb/components/shared/page-link";
import { Section } from "@wb/components/shared/section";
import { SettingsRow } from "@wb/components/shared/settings-section";
import { DayAndTime, FromNow } from "@wb/components/shared/when";
import { Button } from "@wb/components/ui/button";
import { Switch } from "@wb/components/ui/switch";
import { Textarea } from "@wb/components/ui/textarea";
import { launchInWords, settingsInWords, standingInWords } from "@wb/features/factories/supervisor-words";
import { conversationPage, type WorkbenchRouteValue } from "@wb/lib/routes";
import type { Supervision } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

/** How many characters it can be told at a time. */
const MOST_CHARACTERS = 4000;

interface Options<Msg> {
  readonly supervision: Supervision;
  readonly now: number | null;
  readonly busy: boolean;
  /** What is typed for it. */
  readonly message: string;
  readonly onType: (message: string) => Msg;
  readonly onLook: Msg;
  readonly onEnd: Msg;
  readonly onTurn: (on: boolean) => Msg;
  readonly onGo: (route: WorkbenchRouteValue) => Msg;
}

export const SupervisorPanel = <Msg>(h: Html.H<Msg>, { busy, message, now, onEnd, onLook, onTurn, onType, supervision }: Options<Msg>) => {
  const { doing, isEnding, isOn, settings } = supervision;
  if (settings === null) {
    return Section(
      h,
      { title: "Supervisor" },
      h.div.class("space-y-1 px-4 py-6 text-center text-xs text-muted-foreground").children(
        h.p.class("text-sm text-foreground").children("Nobody looks after this factory"),
        h.p.children("Give it a ", h.code.class("font-mono text-foreground").children("supervisor"), " in its code: an agent that looks at what it makes as often as you say, and puts right what goes wrong."),
      ),
    );
  }
  const { dot, text, title } = standingInWords(supervision, now);
  const { length } = message.trim();
  const isTooLong = length > MOST_CHARACTERS;
  return Section(
    h,
    { title: "Supervisor" },
    SettingsRow(
      h,
      {
        title: [h.span.class(cn("size-2 shrink-0 rounded-full", dot)), title],
        text: h.span.class("break-words").children(text),
        control: [
          doing === null || isEnding ? null : Button(h, { variant: "outline", size: "xs", props: { disabled: busy } }).on("click", onEnd).children("End it"),
          Switch(h, { label: "Supervisor", checked: isOn, disabled: busy, onToggle: ({ checked }) => onTurn(checked) }),
        ],
        isSmall: true,
      },
      h.p.class("text-xs leading-relaxed text-muted-foreground").children(settingsInWords(settings)),
      Folded(h, { words: "What it is told to look at" }, h.p.class("pt-2 text-xs leading-relaxed break-words whitespace-pre-line text-foreground").children(settings.prompt)),
    ),
    h.div.class("space-y-2 px-3 py-3 sm:px-4").children(
      h.div.class("flex flex-col gap-2 sm:flex-row sm:items-end").children(
        Textarea(h, { class: "min-h-9 flex-1 py-1.5", props: { value: message, disabled: busy }, onUpdate: ({ value }) => onType(value) }).attrs({
          rows: "1",
          "aria-label": "Message to the supervisor",
          placeholder: "Tell it something, or leave this empty",
        }),
        Button(h, { class: "sm:h-9", props: { disabled: busy || isEnding || isTooLong } }).on("click", onLook).children(length === 0 ? "Look now" : "Send, and look now"),
      ),
      isTooLong && h.p.attr("role", "status").class("text-xs text-destructive").children(`This has ${length} characters, and it takes ${MOST_CHARACTERS} at a time.`),
    ),
  );
};

/** Each time that it was started, with what it found. The conversation of one has all that it said and did. */
export const SupervisorHistory = <Msg>(h: Html.H<Msg>, { now, onGo, supervision: { launches } }: Pick<Options<Msg>, "supervision" | "now" | "onGo">) =>
  launches.length === 0
    ? null
    : Section(
        h,
        { title: "What it found" },
        ...launches.map((launch) => {
          const { looks, runId, startedAt } = launch;
          return h.div.key(runId).class("space-y-2 px-3 py-3 sm:px-4").children(
            h.div.class("flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground").children(
              h.p.children(h.span.class("text-sm font-medium text-foreground").children(FromNow(h, startedAt, now)), h.span.class("ml-2").children(launchInWords(launch))),
              PageLink(h, conversationPage({ runId, stageId: null, sessionId: standingSessionId(runId) }), onGo).class("text-foreground").children("Conversation"),
            ),
            looks.length === 0
              ? h.p.class("text-xs text-muted-foreground").children("It has said nothing of a look yet.")
              : h.ul.class("space-y-2").children(
                  looks.map(({ at, found }) =>
                    h.li.key(at).class("text-sm leading-relaxed break-words whitespace-pre-line").children(
                      looks.length > 1 && h.span.class("mr-2 text-xs text-muted-foreground").children(DayAndTime(h, at)),
                      found,
                    ),
                  ),
                ),
          );
        }),
      );
