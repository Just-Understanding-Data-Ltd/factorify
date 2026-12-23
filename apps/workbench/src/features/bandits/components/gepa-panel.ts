import type { Html } from "effect/ui/html";
import { SettingsRow, SettingsSection } from "@wb/components/shared/settings-section";
import { factoryName } from "@wb/components/shared/run-columns";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { runHref } from "@wb/lib/routes";
import type { BanditArmRow, FactoryRow, GepaState } from "@wb/lib/types";

type Proposal = NonNullable<GepaState["factories"][number]["proposal"]>;

/** How the last proposal stands, after the words "The last proposal". */
const STANDING: Readonly<Record<Proposal["status"], string>> = {
  queued: "is queued",
  running: "is being written",
  collecting: "is written, and is about to become a candidate",
  awaiting_decision: "waits for your decision",
  activated: "was activated",
  retired: "was retired",
  refused: "could not become an arm",
  failed: "failed",
  cancelled: "was cancelled",
};

const inWords = new Intl.ListFormat("en");

/** Whether instructions may improve, a way to ask for each factory that lets them, and the candidates that somebody has to decide on. */
export const GepaPanel = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly gepa: GepaState;
    readonly factories: ReadonlyArray<FactoryRow>;
    /** The factory that the page is limited to, if any. */
    readonly onlyFactory: string | undefined;
    /** All arms, among which the one that a candidate was made from is looked for. */
    readonly arms: ReadonlyArray<BanditArmRow>;
    /** The arms that the page is limited to. The candidates among them are shown. */
    readonly shown: ReadonlyArray<BanditArmRow>;
    readonly busy: boolean;
    readonly onPropose: (factoryId: string) => Msg;
    readonly onDecide: (proposalId: string, slug: string, decision: "activate" | "retire") => Msg;
  },
) => {
  const { arms, gepa, onlyFactory } = opts;
  const called = (id: string) => factoryName(opts.factories, id);
  const willing = gepa.factories.filter(({ factoryId }) => !onlyFactory || factoryId === onlyFactory);
  const undecided = opts.shown.flatMap((arm) => (arm.proposal && arm.status === "candidate" ? [{ ...arm, proposal: arm.proposal }] : []));

  const runLink = (label: string, runId: string) =>
    h.a
      .attr("href", runHref(runId))
      .class("rounded-sm underline decoration-muted-foreground/40 underline-offset-4 outline-none hover:text-foreground hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring")
      .children(label);

  const off = () => SettingsRow(h, { title: "Not switched on", text: gepa.howToEnable ?? "GEPA is off." });

  const nobody = () =>
    SettingsRow(h, {
      title: `${onlyFactory ? `${called(onlyFactory)} does not let` : "No factory lets"} an agent do this yet`,
      text: ["To let it, add ", h.code.class("font-mono text-foreground/80").children('improve: { agents: ["writer"] }'), ` to the code of ${onlyFactory ? "this" : "a"} factory, with the agents whose instructions may change, and load it again.`],
    });

  const factoryRow = ({ agents, factoryId, proposal }: GepaState["factories"][number]) =>
    SettingsRow(h, {
      title: called(factoryId),
      text: [
        `Improves what ${inWords.format(agents)} ${agents.length === 1 ? "is" : "are"} told.`,
        proposal && h.span.children(" ", runLink("The last proposal", proposal.runId), ` ${STANDING[proposal.status]}.`),
        proposal?.notice && h.span.class("block text-amber-300").children(proposal.notice),
      ],
      control: Button(h, { variant: "outline", size: "sm", props: { disabled: opts.busy || proposal?.underWay === true } })
        .attr("aria-label", `Propose better instructions for ${called(factoryId)}`)
        .on("click", () => opts.onPropose(factoryId))
        .children("Propose"),
    });

  const instructions = (label: string, text: string) =>
    h.div.key(label).class("min-w-0 space-y-1").children(
      h.div.class("text-xs text-muted-foreground").children(label),
      h.div
        .attrs({ role: "region", "aria-label": label, tabindex: "0" })
        .class("max-h-96 overflow-y-auto rounded-lg bg-muted/40 px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap outline-none wrap-anywhere focus-visible:ring-2 focus-visible:ring-ring")
        .children(text === "" ? "None" : text),
    );

  const candidate = ({ factory_id: factoryId, id, parent_arm_id: parentId, proposal, slug }: (typeof undecided)[number]) => {
    const parent = arms.find((arm) => arm.id === parentId);
    const decide = (decision: "activate" | "retire") => () => opts.onDecide(proposal.runId, slug, decision);
    return h.section.key(id).attr("aria-label", `Candidate ${slug}`).children(
      SettingsRow(
        h,
        {
          title: slug,
          text: [`New instructions for ${proposal.agent} in ${called(factoryId)}${parent ? `, made from ${parent.slug}` : ""}. `, runLink("See the run that wrote them", proposal.runId)],
          control: [
            Button(h, { variant: "outline", size: "sm", props: { disabled: opts.busy } }).attr("aria-label", `Retire ${slug}`).on("click", decide("retire")).children("Retire"),
            Button(h, { size: "sm", props: { disabled: opts.busy } }).attr("aria-label", `Activate ${slug}`).on("click", decide("activate")).children("Activate"),
          ],
        },
        h.div.class("space-y-1 text-xs").children(h.div.class("text-muted-foreground").children("What went wrong"), h.p.class("leading-relaxed whitespace-pre-wrap wrap-anywhere").children(proposal.diagnosis)),
        h.div.class("grid gap-3 lg:grid-cols-2").children(instructions("Instructions now", proposal.now), instructions("Proposed instructions", proposal.after)),
        proposal.now === proposal.before
          ? null
          : h.p.class("text-xs text-amber-300").children("These instructions have changed since the proposal was made, which was written without that change."),
      ),
    );
  };

  return SettingsSection(
    h,
    {
      title: ["Better instructions", Badge(h, { variant: "outline", class: "text-[11px] text-muted-foreground" }).children(gepa.enabled ? "On" : "Off")],
      text: "An agent reads the runs that went wrong and writes better instructions for the agents of a factory. Its proposal is a new arm, a candidate, which no run uses until you activate it. This is called GEPA.",
    },
    ...(!gepa.enabled ? [off()] : willing.length === 0 ? [nobody()] : willing.map(factoryRow)),
    ...undecided.map(candidate),
  );
};
