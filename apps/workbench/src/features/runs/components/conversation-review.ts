import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Icon } from "@wb/lib/icon";
import { ShieldAlertIcon } from "@wb/lib/icons";
import type { ApprovalRow } from "@wb/lib/types";

/** What can be decided beside a conversation. */
export const Verdict = Schema.Literals(["good", "bad", "rewind"]);

/** What the run waits for a person to decide, which may be done here too. */
export const PendingReview = <Msg>(
  h: Html.H<Msg>,
  { approval, isBusy, onDecide }: { readonly approval: ApprovalRow; readonly isBusy: boolean; readonly onDecide: (verdict: typeof Verdict.Type) => Msg },
) => {
  const decide = (verdict: typeof Verdict.Type, words: string, variant: "default" | "outline" | "ghost") =>
    Button(h, { variant, size: "sm", props: { disabled: isBusy } }).on("click", () => onDecide(verdict)).children(words);
  return h.div
    .key(approval.id)
    .class("mx-auto flex w-full max-w-[46rem] flex-wrap items-center gap-x-4 gap-y-3 rounded-2xl border border-amber-400/25 bg-amber-400/[0.05] py-3 pr-3 pl-4")
    .attrs({ role: "group", "aria-label": `Review of ${approval.gate_id}` })
    .children(
      Icon(h, ShieldAlertIcon, { class: "size-4 shrink-0 text-amber-400" }),
      h.div.class("min-w-0 flex-1 basis-56 text-sm").children(
        h.p.class("font-medium").children(`The run waits for your review: ${approval.gate_id}`),
        approval.note ? h.p.class("mt-0.5 whitespace-pre-wrap wrap-anywhere text-muted-foreground").children(approval.note) : null,
      ),
      h.div.class("ml-auto flex shrink-0 items-center gap-1.5").children(decide("bad", "Reject", "ghost"), decide("rewind", "Send back", "outline"), decide("good", "Approve", "default")),
    );
};
