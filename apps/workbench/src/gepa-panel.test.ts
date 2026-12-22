import { describe, it } from "vitest";
import { Command, UiSchema } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { BanditArmRow, BanditsPageData, GepaState } from "./domain/types";
import { SetBanditArmStatusCommand, TriggerGepaCommand } from "./queries";
import { BanditsPage } from "./pages/bandits-page";
import { navigatePush, WorkbenchRoute } from "./routes";

const { text } = Locator;
const { label, role } = HtmlLocator;
const button = (name: string) => role("button", { name });

const arm = (over: Partial<BanditArmRow>): BanditArmRow => ({
  id: "arm-1",
  factory_id: "articles",
  slug: "dry",
  status: "active",
  optimizer: null,
  config_json: "{}",
  trials: 3,
  successes: 1,
  reward_sum: 1,
  ...over,
});
const proposal = { runId: "run_gepa_1", agent: "writer", diagnosis: "The point comes late", before: "Write in Markdown.", after: "Lead with the point." };
const candidate = arm({ id: "arm-2", slug: "dry-gepa-1", status: "candidate", optimizer: "gepa", proposal });

const page = (gepa: Partial<GepaState>, arms: ReadonlyArray<BanditArmRow> = [arm({ onFrontier: true })], factory?: string) => {
  const data: BanditsPageData = {
    arms,
    gepa: { enabled: true, howToEnable: null, factories: [{ factoryId: "articles", agents: ["writer"], proposal: null }], ...gepa },
    factories: [],
    providerPacing: { weights: [], config: { enabled: false, reserveFloorPct: 0 } },
    alignment: {},
  };
  return HtmlScene.start(BanditsPage, factory === undefined ? {} : { factory }).loaded("data", data).loaded("providers", []);
};

const Answered = UiSchema.TaggedEnum({ Answered: {} });
const answered = () => Answered.Answered();
const ends = Command.match({ onSuccess: answered, onFailure: answered });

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
    page({}).expect(text("frontier")).toExist().click(button("Propose for articles")).expectHas(TriggerGepaCommand.make({ factoryId: "articles" }).pipe(ends));
  });

  it("links to the last proposal, and says when no worker can carry it out", () => {
    const proposal = { runId: "run_gepa_9", status: "queued", notice: 'No online worker can ask "codex"' };
    page({ factories: [{ factoryId: "articles", agents: ["writer"], proposal }] })
      .expect(text('No online worker can ask "codex"')).toExist()
      .click(button("Last proposal: run_gepa_9 (queued)"))
      .expectHas(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId: "run_gepa_9" }, search: {} })));
  });

  it("shows why and what a candidate changes, and lets a person activate or retire it", () => {
    const open = () => page({}, [arm({}), candidate]);
    open()
      .expect(text("The point comes late")).toExist()
      .expect(label("Instructions now")).toHaveText("Write in Markdown.")
      .expect(label("Proposed instructions")).toHaveText("Lead with the point.")
      .click(button("Activate dry-gepa-1"))
      .expectHas(SetBanditArmStatusCommand.make({ armId: "arm-2", status: "active" }).pipe(ends));
    open().click(button("From run run_gepa_1")).expectHas(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId: "run_gepa_1" }, search: {} })));
    open().click(button("Retire dry-gepa-1")).expectHas(SetBanditArmStatusCommand.make({ armId: "arm-2", status: "retired" }).pipe(ends));
    page({}, [{ ...candidate, status: "retired" }]).expect(button("Activate dry-gepa-1")).toBeAbsent();
  });
});
