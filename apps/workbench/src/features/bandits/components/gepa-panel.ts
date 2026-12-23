import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import type { BanditArmRow, GepaState } from "@wb/lib/types";

/** Whether instructions may improve, a button for each factory that opted in, and the candidates somebody has to decide on. */
export const GepaPanel = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly gepa: GepaState;
    /** The factory the page is limited to, if any. */
    readonly onlyFactory: string | undefined;
    readonly arms: ReadonlyArray<BanditArmRow>;
    readonly busy: boolean;
    readonly onPropose: (factoryId: string) => Msg;
    readonly onDecide: (proposalId: string, slug: string, decision: "activate" | "retire") => Msg;
    readonly onOpenRun: (runId: string) => Msg;
  },
) => {
  const { enabled, howToEnable, factories } = opts.gepa;
  const undecided = opts.arms.flatMap((arm) => (arm.proposal && arm.status === "candidate" ? [{ ...arm, proposal: arm.proposal }] : []));

  const openRun = (label: string, runId: string) =>
    Button(h, { variant: "link", size: "xs", class: "px-0 h-auto font-mono" })
      .on("click", () => opts.onOpenRun(runId))
      .children(label);

  const instructions = (label: string, text: string) =>
    h.div.key(label).class("space-y-1 min-w-0").children(
      h.div.class("text-[11px] text-muted-foreground").children(label),
      h.pre
        .attr("aria-label", label)
        .class("rounded-md border border-border/60 p-2 text-xs font-mono whitespace-pre-wrap break-words max-h-64 overflow-auto")
        .children(text === "" ? "(none)" : text),
    );

  return Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
    CardHeader(h).children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        CardTitle(h, { class: "text-sm" }).children("Better instructions (GEPA)"),
        Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(enabled ? "on" : "off"),
      ),
    ),
    CardContent(h, { class: "space-y-3" }).children(
      h.p.class("text-xs text-muted-foreground").children(
        "An agent reads the runs that went wrong and proposes new instructions as a candidate. No run uses a candidate until you activate it.",
      ),
      !enabled
        ? h.p.class("text-xs text-amber-300").children(howToEnable ?? "GEPA is off.")
        : factories.length === 0
          ? h.p.class("text-xs text-muted-foreground").children(
              `${opts.onlyFactory ? `"${opts.onlyFactory}" has not` : "No factory has"} opted in. Add improve: { agents: ["<agent>"] } to ${opts.onlyFactory ? "it" : "one"} and load it again.`,
            )
          : h.div.class("space-y-2").children(
              factories.map(({ factoryId, agents, proposal }) =>
                h.div.key(factoryId).class("flex flex-wrap items-center gap-2 text-xs text-muted-foreground").children(
                  Button(h, { variant: "outline", size: "sm", props: { disabled: opts.busy } })
                    .attr("title", `Improves: ${agents.join(", ")}`)
                    .on("click", () => opts.onPropose(factoryId))
                    .children(`Propose for ${factoryId}`),
                  ...(proposal
                    ? [openRun(`Last proposal: ${proposal.runId} (${proposal.status.replace("_", " ")})`, proposal.runId), ...(proposal.notice ? [h.span.class("text-amber-300").children(proposal.notice)] : [])]
                    : []),
                ),
              ),
            ),
      ...undecided.map(({ id, slug, factory_id, proposal }) =>
        h.section.key(id).attr("aria-label", `Candidate ${slug}`).class("rounded-lg border border-border/60 p-3 space-y-2").children(
          h.div.class("flex flex-wrap items-center justify-between gap-2").children(
            h.h3.class("text-xs font-semibold font-mono").children(`${slug}: ${proposal.agent} in ${factory_id}`),
            h.div.class("flex items-center gap-2").children(
              Button(h, { size: "xs", props: { disabled: opts.busy } })
                .attr("aria-label", `Activate ${slug}`)
                .on("click", () => opts.onDecide(proposal.runId, slug, "activate"))
                .children("Activate"),
              Button(h, { variant: "outline", size: "xs", props: { disabled: opts.busy } })
                .attr("aria-label", `Retire ${slug}`)
                .on("click", () => opts.onDecide(proposal.runId, slug, "retire"))
                .children("Retire"),
            ),
          ),
          h.p.class("text-xs").children(proposal.diagnosis),
          h.div.class("grid grid-cols-1 lg:grid-cols-2 gap-3").children(
            instructions("Instructions now", proposal.now),
            instructions("Proposed instructions", proposal.after),
          ),
          ...(proposal.now === proposal.before
            ? []
            : [h.p.class("text-xs text-amber-300").children("These instructions have changed since the proposal was made, which was written without that change.")]),
          openRun(`From run ${proposal.runId}`, proposal.runId),
        ),
      ),
    ),
  );
};
