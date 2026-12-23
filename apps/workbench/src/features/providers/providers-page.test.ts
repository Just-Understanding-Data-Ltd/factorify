/** Which provider the page shows and what it says while nothing can run. What is done with one is tested beside its panel. */
import { Head, Router } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { refresh } from "../../lib/queries";
import { navigateReplace, WorkbenchRoute } from "../../lib/routes";
import type { ProviderCredentialView, WorkerRow } from "../../lib/types";
import { button, click, link } from "../../testing";
import { busy, providerView, signInFlow, worker } from "../../testing/fixtures";
import { AddProvider } from "./components/add-provider";
import { ProviderPanel } from "./components/provider-panel";
import { ProvidersPage } from "./providers-page";

const claude = providerView("claude", { displayName: "Claude Code", protocol: "claude-agent-rpc", authMode: "oauth", oauthStatus: "authenticated", oauthAccount: "sam@example.com" });
const codex = providerView("codex", { displayName: "Codex", protocol: "codex-app-server", authMode: "oauth", oauthStatus: "unauthenticated" });
const studio = worker("studio", { capabilities_json: '["agent","agent:claude","agent:codex"]' });

const chosen = Locator.attr("aria-current", "true");
const at = (provider?: string) => WorkbenchRoute.Providers({ search: provider === undefined ? {} : { provider } });

const open = (provider?: string, { providers = [claude, codex], workers = [studio] }: { readonly providers?: ReadonlyArray<ProviderCredentialView>; readonly workers?: ReadonlyArray<WorkerRow> } = {}) =>
  HtmlScene.start(ProvidersPage, at(provider).search).loaded("providers", providers).loaded("workers", workers);

describe("the page of the providers", () => {
  it("lists each with how it stands, as a link to it", () => {
    open()
      .expect(link(/Claude Code.*Signed in as sam@example.com/)).toHaveAttribute("href", "/settings/providers?provider=claude")
      .expect(link(/Codex.*Not signed in/)).toHaveAttribute("href", "/settings/providers?provider=codex");
  });

  it("shows the one that its address names, and else the first", () => {
    open().expect(chosen).toHaveText(/Claude Code/).childEmit(ProviderPanel, "claude", { _tag: "Removed" });
    open("codex").expect(chosen).toHaveText(/Codex/).childEmit(ProviderPanel, "codex", { _tag: "Removed" });
  });

  // It showed the first one instead, as if that was what the link had led to.
  it("says so when there is none of the name in its address", () => {
    open("codex-work").expect(chosen).toBeAbsent().expect(Locator.text("There is no provider codex-work.")).toExist();
  });

  // The address keeps the choice, so that the back button leads to the one before and a link shows the same one.
  it("puts the one that is chosen in its address, and leaves a click for a new tab to the browser", () => {
    const patch = Router.patchSearch(WorkbenchRoute, at(), { provider: "codex" }, { history: "push" });
    open().click(link(/Codex/)).expectHas(patch);
    expect(open().fire(link(/Codex/), "click", click({ meta: true })).expectIgnored().pending).toEqual([]);
  });

  it("goes back to the list once the one it shows is removed, and to a new one once it is added", () => {
    open("codex").childEmit(ProviderPanel, "codex", { _tag: "Removed" }).expectHas(navigateReplace(at()));
    open()
      .click(button("Add provider"))
      .childEmit(AddProvider, { _tag: "Added", providerId: "claude-work" })
      .expectHas(Router.patchSearch(WorkbenchRoute, at(), { provider: "claude-work" }, { history: "push" }));
  });

  // They once read the whole workbench again: the page itself did, every four seconds of a sign-in.
  it("is read again without the rest of the workbench, by hand and while a sign-in runs", () => {
    const again = refresh("providers");
    const tick = { _tag: "PollTick" } as const;
    open().click(button("Refresh")).expectHas(again);
    open(undefined, { providers: [claude, { ...codex, activeOAuthFlow: signInFlow({ providerId: "codex" }) }] }).subscription("workbench/ProvidersPoll", tick).expectHas(again);
    expect(open().subscription("workbench/ProvidersPoll", tick).pending).toEqual([]);
  });

  it("says when no worker is connected, and when none of them runs agents", () => {
    const code = (text: string) => Locator.text(text, { exact: true });
    open().expect(Locator.text("No worker is connected")).toBeAbsent();
    open(undefined, { workers: [{ ...studio, status: "offline" }] })
      .expect(Locator.text("No worker is connected")).toExist()
      .expect(code("pnpm factorify worker start")).toExist();
    open(undefined, { workers: [worker("render", { capabilities_json: '["cpu"]' })] })
      .expect(Locator.text("No worker is connected")).toBeAbsent()
      .expect(Locator.text("No connected worker runs agents")).toExist()
      .expect(code("agent=4")).toExist();
  });

  // What was typed for a provider went with the page when one of its reads failed.
  it("keeps what it shows when it cannot be read again, and says why", () => {
    open()
      .loadFailed("providers", busy)
      .expect(HtmlLocator.role("alert")).toHaveText(/Busy/)
      .expect(chosen).toHaveText(/Claude Code/);
  });

  it("is named in the tab", () => {
    expect(Story.head(open().current)).toContainEqual(Head.title("Providers · Factorify"));
  });
});
