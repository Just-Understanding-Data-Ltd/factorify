/** Going from one provider to another, with the workbench as it runs. */
import { Effect } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { expect, it, vi } from "vitest";
import { WorkbenchRoute } from "../../lib/routes";
import { inWorkbench, link } from "../../testing";
import { providerView, worker } from "../../testing/fixtures";

const providers = [
  providerView("claude", { displayName: "Claude Code", protocol: "claude-agent-rpc", authMode: "oauth", oauthStatus: "authenticated" }),
  providerView("openrouter", { displayName: "OpenRouter", isBuiltin: false, baseUrl: "https://service.test/v1" }),
];
const workers = [worker("studio", { capabilities_json: '["agent"]' })];

const key = HtmlLocator.label("API key");
const panelOf = (name: string) => HtmlLocator.role("heading", { name });

// The browser keeps what a page held for its back button: the key was kept there in the clear, and shown again.
it("forgets a key that was typed for a provider once another one is chosen, also after the back button", () => {
  vi.stubGlobal("fetch", (url: string) => {
    const answers: Record<string, object> = { "/v1/providers": { providers }, "/v1/workers": { workers }, "/v1/approvals": { approvals: [] } };
    return Promise.resolve(Response.json(answers[new URL(url, "http://workbench").pathname] ?? { ok: true }));
  });
  const shown = Router.currentRoute(WorkbenchRoute);
  return inWorkbench("/settings/providers?provider=openrouter", (play) =>
    Effect.gen(function* () {
      yield* play.type(key, "a-key-for-openrouter");
      yield* play.click(link(/Claude Code/));
      yield* play.expect(panelOf("Claude Code")).toExist();
      yield* play.expect(key).toBeAbsent();
      expect(yield* shown).toMatchObject({ search: { provider: "claude" } });

      yield* (yield* Router.Router).back;
      yield* play.expect(panelOf("OpenRouter")).toExist();
      yield* play.expect(key).toHaveValue("");
      expect(yield* shown).toMatchObject({ search: { provider: "openrouter" } });
    }),
  );
});
