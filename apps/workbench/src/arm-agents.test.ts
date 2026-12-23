import { describe, it } from "vitest";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { reasoningOption } from "@factorify/provider-core/model";
import type { BanditsPageData, FactoryRow } from "./domain/types";
import { CreateBanditArmCommand } from "./queries";
import { BanditsPage } from "./pages/bandits-page";
import { anyAnswer, button } from "./testing";
import { armRow, factoryRow, nobodySaidAnything, providerView } from "./testing/fixtures";

const { inside, tag, text } = Locator;
const { label } = HtmlLocator;

const effort = reasoningOption("effort", "Effort", [{ id: "low" }, { id: "high" }]);
const claude = providerView("claude", { offered: {
  models: [
    { id: "opus", label: "Opus", isDefault: true, options: [effort, { id: "fastMode", label: "Fast mode", type: "boolean" }] },
    { id: "haiku", label: "Haiku", options: [] },
  ],
  fallbackOptions: [],
  reportedAt: "2026-12-22T07:00:00Z",
  workerId: "studio-1",
} });

const articles: Partial<FactoryRow> = {
  workflow_name: "article",
  workflow_version: 1,
  agents: [{ name: "writer", model: "opus", reasoning: "high" }, { name: "critic" }],
};

const page = (config: object, over: Partial<FactoryRow> = {}, providers = [claude, providerView("codex", { offered: null })]) => {
  const data: BanditsPageData = {
    arms: [armRow({ config_json: JSON.stringify(config) })],
    gepa: { enabled: false, howToEnable: null, factories: [] },
    providerPacing: { weights: [], config: { enabled: false, reserveFloorPct: 0 } },
  };
  return HtmlScene.start(BanditsPage, {})
    .loaded("data", data)
    .loaded("factories", [factoryRow("articles", { ...articles, ...over })])
    .loaded("annotations", nobodySaidAnything)
    .loaded("providers", providers);
};
const options = (name: string) => tag("option").pipe(inside(label(name)));

const created = (config: object, role: "explore" | "gepa" = "explore") =>
  CreateBanditArmCommand.make({ factoryId: "articles", slug: "dry-2", role, status: "active", parentArmId: "arm-1", configJson: JSON.stringify(config) }).pipe(anyAnswer);

describe("the agents of an arm", () => {
  it("are listed with what the arm changes", () => {
    page({ tone: "dry", agents: { writer: { model: "haiku" } } }).expect(text("writer: haiku")).toExist();
    page({ tone: "dry" }).expect(text("as declared")).toExist();
    page({ reasoning: "deep" }, { workflow_name: null, workflow_version: null }).expect(button("Set the agents of dry")).toBeAbsent();
  });

  it("are set from the models a worker reported, and saved as a new arm", () => {
    const scene = page({ tone: "dry", role: "gepa", configHash: "ab", createdBy: "operator", agents: { critic: { instanceId: "codex" } } }).click(button("Set the agents of dry"));
    // Its own model takes two levels, and one more setting.
    scene.expect(options("Reasoning of writer")).toHaveCount(3);
    scene
      .change(label("Reasoning of writer"), "low")
      .change(label("Fast mode of writer"), "true")
      .click(button("Save as new arm"))
      .expectHas(created({ tone: "dry", agents: { critic: { instanceId: "codex" }, writer: { reasoning: "low", options: { fastMode: true } } } }, "gepa"));
  });

  it("offer another model its own settings, and drop those of the one before", () => {
    const open = () => page({ agents: { writer: { reasoning: "low", options: { fastMode: true } } } }).click(button("Set the agents of dry"));
    open()
      .change(label("Model of writer"), "haiku")
      .expect(label("Reasoning of writer")).toBeAbsent()
      .expect(label("Fast mode of writer")).toBeAbsent()
      .click(button("Save as new arm"))
      .expectHas(created({ agents: { writer: { model: "haiku" } } }));
    open().change(label("Model of writer"), "haiku").change(label("Model of writer"), "").click(button("Save as new arm")).expectHas(created({}));
  });

  it("can name any model while no worker has listed them", () => {
    page({}, {}, [])
      .click(button("Set the agents of dry"))
      .type(label("Model of critic"), "gpt-next")
      .click(button("Save as new arm"))
      .expectHas(created({ agents: { critic: { model: "gpt-next" } } }));
  });

  it("are one for a factory that names none, set by the arm itself", () => {
    page({ provider: "codex", tone: "dry" }, { agents: [] })
      .expect(text("codex")).toExist()
      .click(button("Set the agents of dry"))
      .change(label("Instance of every agent"), "claude")
      .change(label("Reasoning of every agent"), "high")
      .click(button("Save as new arm"))
      .expectHas(created({ tone: "dry", provider: "claude", reasoning: "high" }));
  });
});
