import { describe, it } from "vitest";
import { Command, UiSchema } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { reasoningOption } from "@tx-agent-kit/provider-core/model";
import type { BanditArmRow, BanditsPageData, FactoryRow, ProviderCredentialView } from "./domain/types";
import { CreateBanditArmCommand } from "./queries";
import { BanditsPage } from "./pages/bandits-page";

const { inside, tag, text } = Locator;
const { label, role } = HtmlLocator;
const button = (name: string) => role("button", { name });

const provider = (providerId: string, offered: ProviderCredentialView["offered"]): ProviderCredentialView => ({
  providerId,
  displayName: providerId,
  protocol: "claude",
  enabled: true,
  authMode: "oauth",
  hasApiKey: false,
  keyHint: null,
  binaryPath: null,
  homePath: null,
  baseUrl: null,
  defaultModel: null,
  isBuiltin: false,
  oauthStatus: "authenticated",
  oauthAccount: null,
  updatedAt: "2026-12-22T07:00:00Z",
  activeOAuthFlow: null,
  offered: offered ?? null,
});

const effort = reasoningOption("effort", "Effort", [{ id: "low" }, { id: "high" }]);
const claude = provider("claude", {
  models: [
    { id: "opus", label: "Opus", isDefault: true, options: [effort, { id: "fastMode", label: "Fast mode", type: "boolean" }] },
    { id: "haiku", label: "Haiku", options: [] },
  ],
  fallbackOptions: [],
  reportedAt: "2026-12-22T07:00:00Z",
  workerId: "studio-1",
});

const factory = (over: Partial<FactoryRow> = {}): FactoryRow => ({
  id: "articles",
  name: "Articles",
  version: "1",
  output_type: "text/markdown",
  workflow_name: "article",
  workflow_version: 1,
  agents: [{ name: "writer", model: "opus", reasoning: "high" }, { name: "critic" }],
  ...over,
});

const arm = (config: object): BanditArmRow => ({
  id: "arm-1",
  factory_id: "articles",
  slug: "dry",
  status: "active",
  optimizer: null,
  config_json: JSON.stringify(config),
  trials: 0,
  successes: 0,
  reward_sum: 0,
});

const page = (config: object, over: Partial<FactoryRow> = {}, providers = [claude, provider("codex", null)]) => {
  const data: BanditsPageData = {
    arms: [arm(config)],
    gepa: { enabled: false, howToEnable: null, factories: [] },
    factories: [factory(over)],
    providerPacing: { weights: [], config: { enabled: false, reserveFloorPct: 0 } },
    alignment: {},
  };
  return HtmlScene.start(BanditsPage, {}).loaded("data", data).loaded("providers", providers);
};
const options = (name: string) => tag("option").pipe(inside(label(name)));

const Answered = UiSchema.TaggedEnum({ Answered: {} });
const answered = () => Answered.Answered();
const created = (config: object, role: "explore" | "gepa" = "explore") =>
  CreateBanditArmCommand.make({ factoryId: "articles", slug: "dry-2", role, status: "active", parentArmId: "arm-1", configJson: JSON.stringify(config) }).pipe(
    Command.match({ onSuccess: answered, onFailure: answered }),
  );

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
