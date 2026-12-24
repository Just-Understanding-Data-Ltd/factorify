import { sentence } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { PageLink } from "@wb/components/shared/page-link";
import { SettingsGroup, SettingsRow } from "@wb/components/shared/settings-section";
import { FromNow } from "@wb/components/shared/when";
import { runPage, type WorkbenchRouteValue } from "@wb/lib/routes";
import type { Supervision } from "@wb/lib/types";

/** Why the factory is stopped, what was changed since, and what is made again to show that this holds. */
export const StopNotice = <Msg>(
  h: Html.H<Msg>,
  { now, onGo, stop: { at, by, changed, reason, trialRunId } }: { readonly stop: NonNullable<Supervision["stopped"]>; readonly now: number | null; readonly onGo: (route: WorkbenchRouteValue) => Msg },
) =>
  SettingsGroup(h, { class: "border-amber-500/40 bg-amber-500/5" }).attrs({ role: "status", "aria-label": "Stopped" }).children(
    SettingsRow(
      h,
      {
        title: [
          h.span.class("size-2 shrink-0 rounded-full bg-amber-400"),
          by === "operator" ? "Stopped by a person" : "Stopped by its supervisor",
          h.span.class("text-xs font-normal text-muted-foreground").children(FromNow(h, at, now)),
        ],
        text: h.span.class("break-words whitespace-pre-line").children(
          [reason && sentence(reason), "What is under way goes on, and what waits is not started.", by === "operator" && "Its supervisor leaves it stopped until you start it."].filter((words) => words).join(" "),
        ),
      },
      changed === null
        ? null
        : h.div.class("space-y-1 text-xs").children(
            h.p.class("text-muted-foreground").children("Changed in its code since:"),
            h.ul.class("list-disc space-y-1 pl-4 text-foreground").children(changed.split("\n").map((change, index) => h.li.key(String(index)).class("break-words").children(change))),
          ),
      trialRunId === null
        ? null
        : h.p.class("text-xs text-muted-foreground").children("One run is made again to show that the change holds. ", PageLink(h, runPage(trialRunId), onGo).class("text-foreground").children("See that run")),
    ),
  );
