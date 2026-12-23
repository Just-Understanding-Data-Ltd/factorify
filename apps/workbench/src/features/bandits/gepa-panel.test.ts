import { describe, it } from "vitest";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { BanditArmRow, GepaState } from "../../lib/types";
import { CreateProposalCommand, DecideProposalCommand } from "./queries";
import { BanditsPage } from "./bandits-page";
import { navigatePush, WorkbenchRoute } from "../../lib/routes";
import { anyAnswer, button } from "../../testing";
import { armRow, banditsData, nobodySaidAnything } from "../../testing/fixtures";

const { text } = Locator;
const { label } = HtmlLocator;

const proposal = { runId: "run_gepa_1", agent: "writer", diagnosis: "The point comes late", before: "Write in Markdown.", now: "Write in Markdown.", after: "Lead with the point." };
const CHANGED = "These instructions have changed since the proposal was made, which was written without that change.";
const candidate = armRow({ id: "arm-2", slug: "dry-gepa-1", status: "candidate", optimizer: "gepa", proposal });

const page = (gepa: Partial<GepaState>, arms: ReadonlyArray<BanditArmRow> = [armRow({ onFrontier: true })], factory?: string) => {
  const data = banditsData(arms, { enabled: true, factories: [{ factoryId: "articles", agents: ["writer"], proposal: null }], ...gepa });
  return HtmlScene.start(BanditsPage, factory === undefined ? {} : { factory }).loaded("data", data).loaded("factories", []).loaded("annotations", nobodySaidAnything).loaded("providers", []);
};

describe("GEPA in the workbench", () => {
  it("says how to switch it on while it is off, and offers nothing", () => {
    page({ enabled: false, howToEnable: "Set enabled = true under [gepa]" })
      .expect(text("Set enabled = true under [gepa]")).toExist()
      .expect(button("Propose for articles")).toBeAbsent();
  });

  it("says how a factory opts in when none has", () => {
    page({ factories: [] }).expect(text('No factory has opted in. Add improve: { agents: ["<agent>"] } to one and load it again.')).toExist();
    page({ factories: [] }, [], "shorts").expect(text('"shorts" has not opted in. Add improve: { agents: ["<agent>"] } to it and load it again.')).toExist();
  });

  it("asks for a proposal for a factory that opted in", () => {
    page({}).expect(text("frontier")).toExist().click(button("Propose for articles")).expectHas(CreateProposalCommand.make({ factoryId: "articles" }).pipe(anyAnswer));
  });

  it("links to the last proposal, and says when no worker can carry it out", () => {
    const proposal = { runId: "run_gepa_9", status: "queued" as const, instanceId: "codex", underWay: true, notice: 'No online worker can ask "codex"' };
    page({ factories: [{ factoryId: "articles", agents: ["writer"], proposal }] })
      .expect(text('No online worker can ask "codex"')).toExist()
      .click(button("Last proposal: run_gepa_9 (queued)"))
      .expectHas(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId: "run_gepa_9" }, search: {} })));
    const answered = { ...proposal, status: "awaiting_decision" as const, underWay: false, notice: null };
    page({ factories: [{ factoryId: "articles", agents: ["writer"], proposal: answered }] }).expect(button("Last proposal: run_gepa_9 (awaiting decision)")).toExist();
  });

  it("shows why and what a candidate changes, and lets a person activate or retire it", () => {
    const open = () => page({}, [armRow(), candidate]);
    open()
      .expect(text("The point comes late")).toExist()
      .expect(label("Instructions now")).toHaveText("Write in Markdown.")
      .expect(label("Proposed instructions")).toHaveText("Lead with the point.")
      .expect(text(CHANGED)).toBeAbsent()
      .click(button("Activate dry-gepa-1"))
      .expectHas(DecideProposalCommand.make({ proposalId: "run_gepa_1", decision: "activate" }).pipe(anyAnswer));
    open().click(button("From run run_gepa_1")).expectHas(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId: "run_gepa_1" }, search: {} })));
    open().click(button("Retire dry-gepa-1")).expectHas(DecideProposalCommand.make({ proposalId: "run_gepa_1", decision: "retire" }).pipe(anyAnswer));
    page({}, [{ ...candidate, status: "retired" }]).expect(button("Activate dry-gepa-1")).toBeAbsent();
  });

  it("shows what the agent is told now, and says so when that has changed since the proposal was made", () => {
    page({}, [armRow(), { ...candidate, proposal: { ...proposal, now: "Write in Markdown. Never name a price." } }])
      .expect(label("Instructions now")).toHaveText("Write in Markdown. Never name a price.")
      .expect(text(CHANGED)).toExist();
  });
});
