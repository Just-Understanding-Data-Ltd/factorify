import { describe, it } from "vitest";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { BanditArmRow, GepaState } from "../../lib/types";
import { CreateProposalCommand, DecideProposalCommand } from "./queries";
import { BanditsPage } from "./bandits-page";
import { anyAnswer, button, link } from "../../testing";
import { armRow, banditsData, factories, nobodySaidAnything } from "../../testing/fixtures";

const { text } = Locator;
const words = (part: string) => text(part, { exact: false });
const { label, role } = HtmlLocator;

const proposal = { runId: "run_gepa_1", agent: "writer", diagnosis: "The point comes late", before: "Write in Markdown.", now: "Write in Markdown.", after: "Lead with the point." };
const CHANGED = "These instructions have changed since the proposal was made, which was written without that change.";
const candidate = armRow({ id: "arm-2", slug: "dry-gepa-1", status: "candidate", optimizer: "gepa", parent_arm_id: "arm-1", proposal });
const [articles, clips] = [
  { factoryId: "articles", agents: ["writer", "critic"], proposal: null },
  { factoryId: "clips", agents: ["editor"], proposal: null },
];

type Filters = { readonly factory?: string; readonly arm?: string; readonly q?: string };
const page = (gepa: Partial<GepaState>, arms: ReadonlyArray<BanditArmRow> = [armRow()], props: Filters = {}) =>
  HtmlScene.start(BanditsPage, props)
    .loaded("data", banditsData(arms, { enabled: true, factories: [articles], ...gepa }))
    .loaded("factories", factories)
    .loaded("annotations", nobodySaidAnything)
    .loaded("providers", []);
const propose = button("Propose better instructions for Articles");

describe("better instructions", () => {
  it("say how to switch them on while they are off, and offer nothing", () => {
    page({ enabled: false, howToEnable: "Set enabled = true under [gepa]" }).expect(text("Set enabled = true under [gepa]")).toExist().expect(propose).toBeAbsent();
  });

  it("say how a factory lets them when none does, or when the chosen one does not", () => {
    page({ factories: [] }).expect(text("No factory lets an agent do this yet")).toExist().expect(text('improve: { agents: ["writer"] }')).toExist();
    page({}, [armRow({ factory_id: "clips" })], { factory: "clips" }).expect(text("Clips does not let an agent do this yet")).toExist().expect(propose).toBeAbsent();
  });

  it("are asked for by a person, for a factory that lets them", () => {
    page({}).expect(words("Improves what writer and critic are told")).toExist().click(propose).expectHas(CreateProposalCommand.make({ factoryId: "articles" }).pipe(anyAnswer));
  });

  it("lead to the last proposal and say how it stands, and why it waits when no worker can carry it out", () => {
    const queued = { runId: "run_gepa_9", status: "queued" as const, instanceId: "codex", underWay: true, notice: 'No online worker can ask "codex"' };
    page({ factories: [{ ...articles, proposal: queued }] })
      .expect(text('No online worker can ask "codex"')).toExist()
      .expect(words("is queued")).toExist()
      .expect(link("The last proposal")).toHaveAttribute("href", "/workflows/run_gepa_9")
      // A factory gets its next one once the last has ended.
      .expect(propose).toBeDisabled();
    const answered = { ...queued, status: "awaiting_decision" as const, underWay: false, notice: null };
    page({ factories: [{ ...articles, proposal: answered }] }).expect(words("waits for your decision")).toExist().expect(propose).toBeDisabled(false);
  });

  it("show why and what a candidate changes, and let a person activate or retire it", () => {
    const open = () => page({}, [armRow(), candidate]);
    const proposed = role("region", { name: "Candidate dry-gepa-1" });
    open()
      .expect(proposed).toHaveText(/New instructions for writer in Articles, made from dry/)
      .expect(text("The point comes late")).toExist()
      .expect(label("Instructions now")).toHaveText("Write in Markdown.")
      .expect(label("Proposed instructions")).toHaveText("Lead with the point.")
      .expect(text(CHANGED)).toBeAbsent()
      .expect(link("See the run that wrote them")).toHaveAttribute("href", "/workflows/run_gepa_1")
      .click(button("Activate dry-gepa-1"))
      .expectHas(DecideProposalCommand.make({ proposalId: "run_gepa_1", decision: "activate" }).pipe(anyAnswer));
    open().click(button("Retire dry-gepa-1")).expectHas(DecideProposalCommand.make({ proposalId: "run_gepa_1", decision: "retire" }).pipe(anyAnswer));
    page({}, [{ ...candidate, status: "retired" }]).expect(button("Activate dry-gepa-1")).toBeAbsent();
  });

  it("show what the agent is told now, and say so when that has changed since the proposal was made", () => {
    page({}, [armRow(), { ...candidate, proposal: { ...proposal, now: "Write in Markdown. Never name a price." } }])
      .expect(label("Instructions now")).toHaveText("Write in Markdown. Never name a price.")
      .expect(text(CHANGED)).toExist();
  });

  it("are those of the chosen factory and arm only, with what was made from that arm", () => {
    const cut = armRow({ id: "arm-3", slug: "cut", factory_id: "clips" });
    const cutter = { ...candidate, id: "arm-4", slug: "cut-gepa-1", factory_id: "clips", parent_arm_id: "arm-3" };
    const open = (props: Filters) => page({ factories: [articles, clips] }, [armRow(), candidate, cut, cutter], props);
    const [ofArticles, ofClips] = [button("Activate dry-gepa-1"), button("Activate cut-gepa-1")];
    open({}).expect(ofArticles).toExist().expect(ofClips).toExist().expect(propose).toExist();
    for (const props of [{ factory: "clips" }, { arm: "arm-3" }, { factory: "clips", arm: "arm-4" }])
      open(props).expect(ofArticles).toBeAbsent().expect(ofClips).toExist().expect(propose).toBeAbsent().expect(button("Propose better instructions for Clips")).toExist();
    open({ factory: "articles", arm: "arm-2" }).expect(ofArticles).toExist().expect(ofClips).toBeAbsent();
    // A candidate is an arm, so a search for arms counts for it. The factories stay: they are not what was looked for.
    open({ q: "cut" }).expect(ofArticles).toBeAbsent().expect(ofClips).toExist().expect(propose).toExist();
  });
});
