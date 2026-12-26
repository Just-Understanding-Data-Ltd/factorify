import { describe, expect, it } from "vitest";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { reasoningOption } from "@factorify/provider-core/model";
import type { BanditArmRow, FactoryRow } from "../../lib/types";
import { CreateBanditArmCommand } from "./queries";
import { BanditsPage } from "./bandits-page";
import { anyAnswer, button, escaped } from "../../testing";
import { armRow, banditsData, busy, factoryRow, nobodySaidAnything, providerView } from "../../testing/fixtures";

const { and, attr, inside, tag, text } = Locator;
const { label, role } = HtmlLocator;

const effort = reasoningOption("effort", "Effort", [{ id: "low" }, { id: "high" }]);
const claude = providerView("claude", { displayName: "Claude Code", offered: {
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

const page = (config: object, over: Partial<FactoryRow> = {}, providers = [claude, providerView("codex", { offered: null })], others: ReadonlyArray<BanditArmRow> = []) => {
  const data = banditsData([armRow({ config_json: JSON.stringify(config) }), ...others]);
  return HtmlScene.start(BanditsPage, {})
    .loaded("data", data)
    .loaded("factories", [factoryRow("articles", { ...articles, ...over })])
    .loaded("annotations", nobodySaidAnything)
    .loaded("providers", providers);
};
/** What is set for an agent, by its name: "Model of writer". */
const of = (agent: string, setting: string) => inside(role("group", { name: agent }), label(setting));
const optionsOf = (agent: string, setting: string) => inside(of(agent, setting), tag("option"));

const created = (config: object, role: "explore" | "gepa" = "explore") =>
  CreateBanditArmCommand.make({ factoryId: "articles", slug: "dry-2", role, status: "active", parentArmId: "arm-1", configJson: JSON.stringify(config) }).pipe(anyAnswer);

const TRY = "Try other agents than dry";
const NAME = label("Name of the new arm");

describe("the agents of an arm", () => {
  // The page said "as declared" of every arm that sets no agent, and nothing of what it does set.
  it("are listed with all else that the arm sets, less what is said of the arm itself", () => {
    const settings = (config: object, over?: Partial<FactoryRow>) => page(config, over).expect(tag("dl"));
    settings({ tone: "dry", role: "explore", configHash: "ab", createdBy: "operator", agents: { writer: { model: "haiku" }, critic: { instanceId: "codex", reasoning: "low", options: { fastMode: true, tier: "flex" }, instructions: "Be kind." } } })
      .toHaveText(/^tone\s*dry\s*writer\s*haiku\s*critic\s*codex, reasoning low, fastMode on, tier flex, instructions of its own$/);
    settings({ seconds: 8, model: "opus", scenes: ["a", "b"] }).toHaveText(/^seconds\s*8\s*model\s*opus\s*scenes\s*\["a","b"\]$/);
    settings({ model: "opus", fallbacks: [{ instanceId: "codex", model: "small" }, { instanceId: "agy" }], agents: { critic: { model: "haiku", fallbacks: [{ instanceId: "agy", model: "big" }] } } })
      .toHaveText(/^model\s*opus\s*fallbacks\s*or else codex small, then agy default model\s*critic\s*haiku, or else agy big$/);
    page({ role: "baseline" }).expect(tag("dl")).toBeAbsent().expect(text("The factory's own settings")).toExist();
  });

  it("can only be set for a factory whose workflow names them", () => {
    page({ reasoning: "deep" }, { workflow_name: null, workflow_version: null }).expect(tag("dl")).toHaveText(/^reasoning\s*deep$/).expect(button(TRY)).toBeAbsent();
  });

  it("are set from the models a worker reported, and saved as a new arm", () => {
    const scene = page({ tone: "dry", role: "gepa", configHash: "ab", createdBy: "operator", agents: { critic: { instanceId: "codex" } } }).click(button(TRY));
    // Its own model takes two levels, and one more setting.
    scene.expect(optionsOf("writer", "Reasoning")).toHaveCount(3);
    scene
      .change(of("writer", "Reasoning"), "low")
      .change(of("writer", "Fast mode"), "true")
      .submit(NAME)
      .expectHas(created({ tone: "dry", agents: { critic: { instanceId: "codex" }, writer: { reasoning: "low", options: { fastMode: true } } } }, "gepa"));
  });

  it("keep their fallbacks with other settings, and lose them with another model", () => {
    const fallbacks = [{ instanceId: "codex", model: "small" }];
    const open = () => page({ agents: { writer: { model: "opus", fallbacks } } }).click(button(TRY));
    open().change(of("writer", "Reasoning"), "low").submit(NAME).expectHas(created({ agents: { writer: { model: "opus", reasoning: "low", fallbacks } } }));
    open().change(of("writer", "Model"), "haiku").submit(NAME).expectHas(created({ agents: { writer: { model: "haiku" } } }));
  });

  it("offer another model its own settings, and drop those of the one before", () => {
    const open = () => page({ agents: { writer: { reasoning: "low", options: { fastMode: true } } } }).click(button(TRY));
    open()
      .change(of("writer", "Model"), "haiku")
      .expect(of("writer", "Reasoning")).toBeAbsent()
      .expect(of("writer", "Fast mode")).toBeAbsent()
      .submit(NAME)
      .expectHas(created({ agents: { writer: { model: "haiku" } } }));
    open().change(of("writer", "Model"), "haiku").change(of("writer", "Model"), "").submit(NAME).expectHas(created({}));
  });

  // Runs may name their arm, and what they earned then went to either of two with one name.
  it("make an arm of a name that no other of its factory has", () => {
    const others = [armRow({ id: "arm-2", slug: "dry-2" }), armRow({ id: "arm-3", slug: "dry-3", factory_id: "clips" })];
    const save = button("Save as new arm");
    const open = page({}, {}, [claude], others).click(button(TRY)).expect(NAME).toHaveValue("dry-3").expect(save).toBeDisabled(false);
    open.type(NAME, " dry-2 ").expect(text("Another arm of articles has this name")).toExist().expect(save).toBeDisabled();
    open.type(NAME, " ").expect(save).toBeDisabled();
  });

  it("stay as they were chosen when the arm could not be made, and the form says why", () => {
    const open = () => page({}).click(button(TRY)).change(of("writer", "Reasoning"), "low").submit(NAME);
    open().keepPending(CreateBanditArmCommand).expect(button("Saving...")).toHaveAttribute("aria-disabled", "true").childEmit(...escaped).fail(CreateBanditArmCommand, busy)
      .expect(role("alert")).toHaveText("It was not saved. Busy").expect(of("writer", "Reasoning")).toHaveValue("low")
      .change(of("writer", "Reasoning"), "high").expect(role("alert")).toBeAbsent();
    open().fail(CreateBanditArmCommand, busy).type(NAME, "drier").expect(role("alert")).toBeAbsent();
    // Enter once more does not ask for a second one.
    const { pending } = open().keepPending(CreateBanditArmCommand).submit(NAME);
    expect(pending).toHaveLength(1);
  });

  it("are left as they were when somebody thinks better of it", () => {
    const dialog = role("dialog", { name: "Try other agents" });
    page({}).click(button(TRY)).expect(dialog).toExist().childEmit(...escaped).expectNone().expect(dialog).toBeAbsent();
  });

  it("can name any model while no worker has listed them", () => {
    page({}, {}, [])
      .click(button(TRY))
      .type(of("critic", "Model"), "gpt-next")
      .submit(NAME)
      .expectHas(created({ agents: { critic: { model: "gpt-next" } } }));
  });

  it("are one for a factory that names none, set by the arm itself", () => {
    page({ provider: "codex", tone: "dry" }, { agents: [] })
      .click(button(TRY))
      .expect(optionsOf("Every agent", "Provider").pipe(and(attr("value", "")))).toHaveText("The factory's own (Claude Code)")
      .change(of("Every agent", "Provider"), "claude")
      .change(of("Every agent", "Reasoning"), "high")
      .submit(NAME)
      .expectHas(created({ tone: "dry", provider: "claude", reasoning: "high" }));
  });
});
