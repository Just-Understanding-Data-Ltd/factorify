import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../../components/ui/sonner";
import { anyAnswer, button, escaped } from "../../../testing";
import { busy, providerView } from "../../../testing/fixtures";
import { CreateProviderCommand } from "../queries";
import { AddProvider, type Agent, Agents } from "./add-provider";

const label = (name: string) => HtmlLocator.label(name);
const name = label("Name");
const folder = label("Settings folder");
const add = button("Add");
const open = (takenIds: ReadonlyArray<string> = ["claude", "codex"]) => HtmlScene.start(AddProvider, { takenIds });
const picked = (agent: Agent, takenIds?: ReadonlyArray<string>) => open(takenIds).childEmit(Agents, { _tag: "Picked", value: agent });
type Created = Parameters<typeof CreateProviderCommand.make>[0];
const creates = (provider: Created) => CreateProviderCommand.make(provider).pipe(anyAnswer);

describe("adding a provider", () => {
  it("starts with the agent, and then asks for a name", () => {
    open().expect(name).toBeAbsent().expect(add).toBeDisabled();
    picked("claude").expect(name).toExist().expect(add).toBeDisabled();
  });

  // Two accounts of one agent in one folder are one account: signing in to the second would sign the first out.
  it("makes its id and a folder of its own from the name", () => {
    picked("claude")
      .type(name, "Work")
      .expect(Locator.text("claude-work")).toExist()
      .expect(folder).toHaveValue("~/.claude-work")
      .click(add)
      .expectHas(creates({ providerId: "claude-work", displayName: "Work", protocol: "claude-agent-rpc", homePath: "~/.claude-work" }));
    // A name that starts with the agent's says it once.
    picked("claude").type(name, "Claude team").click(add).expectHas(creates({ providerId: "claude-team", displayName: "Claude team", protocol: "claude-agent-rpc", homePath: "~/.claude-team" }));
  });

  it("leaves a folder that was typed as it is", () => {
    picked("codex").type(folder, "/srv/codex").type(name, "Team").expect(folder).toHaveValue("/srv/codex").type(folder, " ").click(add)
      .expectHas(creates({ providerId: "codex-team", displayName: "Team", protocol: "codex-app-server" }));
  });

  it("asks for a folder only where one keeps the accounts apart, and says where nothing does", () => {
    for (const agent of ["agy", "pi", "opencode", "t3", "openai-compat"] as const) picked(agent).expect(folder).toBeAbsent();
    picked("agy").expect(Locator.text("shares the account")).toExist();
    picked("claude").expect(Locator.text("shares the account")).toBeAbsent();
  });

  it("names a service after itself, which works with a key", () => {
    picked("openai-compat").type(name, "OpenRouter").click(add).expectHas(creates({ providerId: "openrouter", displayName: "OpenRouter", protocol: "openai-compat", authMode: "api_key" }));
  });

  it("refuses a name whose id there is already", () => {
    picked("claude", ["claude", "claude-work"]).type(name, "work").expect(Locator.text("claude-work is taken. Choose another name.")).toExist().expect(name).toHaveAttribute("aria-invalid", "true").expect(add).toBeDisabled();
    // Nothing is left of it that an id can be made of.
    picked("openai-compat").type(name, "***").expect(add).toBeDisabled();
  });

  it("keeps what was typed when the control plane refuses, with its reason", () => {
    picked("claude").type(name, "Work").click(add).fail(CreateProviderCommand, busy).expect(HtmlLocator.role("alert")).toHaveText("Busy").expect(name).toHaveValue("Work").expect(add).toBeDisabled(false);
  });

  // Nobody heard whether it was added once the form was gone.
  it("stays until there is an answer", () => {
    picked("claude").type(name, "Work").click(add).keepPending(CreateProviderCommand).expect(button("Adding...")).toHaveAttribute("aria-disabled", "true")
      .childEmit(...escaped).fail(CreateProviderCommand, busy).expect(HtmlLocator.role("alert")).toHaveText("Busy").childEmit(...escaped).emitted({ _tag: "Closed" });
  });

  // The control plane makes the id, so it is not for the page to say what it became.
  it("tells the page under which id it was added", () => {
    picked("claude").type(name, "Work").click(add)
      .resolve(CreateProviderCommand, { provider: providerView("claude-work-2", { displayName: "Work" }) })
      .sent(ToastProvider, toast.success({ id: "provider-claude-work-2", title: "Work was added" }))
      .emitted({ _tag: "Added", providerId: "claude-work-2" });
  });

  it("can be left", () => {
    open().childEmit(...escaped).emitted({ _tag: "Closed" });
  });
});
