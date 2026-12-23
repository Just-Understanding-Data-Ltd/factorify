import type { Html } from "effect/ui/html";
import { SettingsRow, SettingsSection } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { WaitingReview } from "@wb/features/runs/components/waiting-review";
import type { Obstacle, RunWait, RunWaits } from "@wb/features/runs/run-waiting";
import { Icon } from "@wb/lib/icon";
import { CopyIcon } from "@wb/lib/icons";
import { entryKey } from "@wb/lib/run-entries";
import { copyText } from "@wb/lib/utils";

/** What to type in a terminal, to copy from. */
const CommandLine = <Msg>(h: Html.H<Msg>, command: string) =>
  h.div.class("flex max-w-full items-center gap-1").children(
    h.code.class("min-w-0 overflow-x-auto rounded-md bg-muted/60 px-2 py-1 font-mono text-xs whitespace-nowrap").children(command),
    Button(h, { variant: "ghost", size: "icon-xs" })
      .attrs({ title: "Copy the command", "aria-label": "Copy the command" })
      .on("click", () => copyText(command))
      .children(Icon(h, CopyIcon, { class: "size-3" })),
  );

/** What a run waits for, a row each, with what a person can do about it. Nothing for a run that waits for nothing. */
export const RunWaitsPanel = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly runId: string;
    readonly waits: RunWaits;
    readonly onOpenRun: (runId: string) => Msg;
    readonly onSendSignal: (name: string) => Msg;
  },
) => {
  const { reviews, others, obstacles } = opts.waits;
  const action = (label: string, message: Msg) => Button(h, { variant: "outline", size: "sm" }).on("click", () => message).children(label);
  const other = ({ title, text, signal, childRunId }: RunWait) =>
    SettingsRow(h, {
      title,
      text,
      control: signal !== undefined ? action("Send the signal", opts.onSendSignal(signal)) : childRunId !== undefined ? action("Open the child run", opts.onOpenRun(childRunId)) : null,
    }).key(title);
  const obstacle = ({ title, text, command }: Obstacle) => SettingsRow(h, { title, text }, command === undefined ? null : CommandLine(h, command)).key(title);

  if (reviews.length + others.length + obstacles.length === 0) return null;
  return h.div.attr("data-run-waits", "true").class("space-y-4").children(
    obstacles.length === 0 ? null : SettingsSection(h, { title: "What is in its way" }, obstacles.map(obstacle)),
    reviews.length + others.length === 0
      ? null
      : SettingsSection(
          h,
          { title: "Waiting for" },
          reviews.map((entry) => WaitingReview(h, { key: entryKey(entry), props: { runId: opts.runId, entry } })),
          others.map(other),
        ),
  );
};
