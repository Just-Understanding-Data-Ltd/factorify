import { Schema } from "effect";
import { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { SettingsRow } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { FormFooter } from "@wb/components/ui/dialog";
import { Input } from "@wb/components/ui/input";
import { LabelledField } from "@wb/components/ui/labelled-field";
import { queueText, slowedText } from "@wb/features/dashboard/queue-room";
import { caution } from "@wb/features/dashboard/components/caution";
import { Section } from "@wb/components/shared/section";
import type { QueueRow } from "@wb/lib/types";

/** What is typed for a new queue. */
export const QueueDraft = Schema.Struct({ id: Schema.String, atOnce: Schema.String });
type QueueDraft = typeof QueueDraft.Type;

/** What has the focus once the form of a new queue is there, and once it is gone again. */
export const NameField = Html.ref("NameField", "input");
export const NewQueueButton = Html.ref("NewQueueButton", "button");

const isCount = (typed: string): boolean => Number.isInteger(Number(typed)) && Number(typed) >= 1;

/** Every queue: what it does now, and what stops it or lets it go on. */
export const QueuesSection = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly queues: ReadonlyArray<QueueRow>;
    readonly repeatedFailures: number;
    readonly busy: boolean;
    /** Null while no queue is being made. */
    readonly draft: QueueDraft | null;
    readonly onDraft: (draft: QueueDraft | null) => Msg;
    readonly onCreate: Msg;
    readonly onAction: (queueId: string, action: "pause" | "resume") => Msg;
  },
) => {
  const { busy, draft, onAction, onCreate, onDraft, queues, repeatedFailures } = opts;
  return Section(
    h,
    {
      title: "Queues",
      action: draft === null ? Button(h, { variant: "outline", size: "xs" }).ref(NewQueueButton).on("click", () => onDraft({ id: "", atOnce: "3" })).children("New queue") : undefined,
    },
    draft &&
      h.form.key("new queue").attr("novalidate", "").class("space-y-3 px-3 py-3 sm:px-4").on("submit", () => onCreate).children(
        h.div.class("grid grid-cols-[minmax(0,1fr)_7rem] gap-3").children(
          LabelledField(
            h,
            { label: "Name" },
            Input(h, { props: { value: draft.id }, onUpdate: ({ value }) => onDraft({ ...draft, id: value }) }).ref(NameField).attr("placeholder", "renders"),
          ),
          LabelledField(
            h,
            { label: "Runs at once" },
            Input(h, { props: { value: draft.atOnce }, onUpdate: ({ value }) => onDraft({ ...draft, atOnce: value }) }).attrs({ type: "number", min: "1", max: "64", inputmode: "numeric" }),
          ),
        ),
        h.p.class("text-xs text-muted-foreground").children("It may spend without a limit, and is written to config.toml too."),
        h.div.class("flex flex-wrap items-center justify-end gap-2").children(
          FormFooter(h, { send: "Create queue", canSend: draft.id.trim() !== "" && isCount(draft.atOnce), busy, onCancel: onDraft(null) }),
        ),
      ),
    ...queues.map((queue) => {
      const { id, status } = queue;
      const slowed = slowedText(queue, repeatedFailures);
      const action = status === "paused" ? "resume" : "pause";
      return SettingsRow(
        h,
        {
          title: [id, status === "active" ? null : StatusBadge(h, status)],
          text: queueText(queue),
          control: Button(h, { variant: "outline", size: "xs", props: { disabled: busy } }).on("click", () => onAction(id, action)).children(action === "resume" ? "Resume" : "Pause"),
        },
        slowed && caution(h, slowed),
      ).key(id);
    }),
  );
};
