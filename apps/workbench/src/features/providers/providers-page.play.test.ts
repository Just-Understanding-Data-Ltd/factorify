/** Going from one provider to another, with the workbench as it runs. */
import { Effect } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import { WorkbenchRoute } from "../../lib/routes";
import { button, inWorkbench, link } from "../../testing";
import { limitsLeft, providerView, WEEKLY, worker } from "../../testing/fixtures";

const providers = [
  providerView("claude", { displayName: "Claude Code", protocol: "claude-agent-rpc", authMode: "oauth", oauthStatus: "authenticated" }),
  providerView("openrouter", { displayName: "OpenRouter", isBuiltin: false, baseUrl: "https://service.test/v1" }),
];
const workers = [worker("studio", { capabilities_json: '["agent"]' })];

const key = HtmlLocator.label("API key");
const panelOf = (name: string) => HtmlLocator.role("heading", { name });

/** Has the control plane answer with these, and with nothing where it would be asked for `gone`. */
const answering = (says: { readonly providers?: ReadonlyArray<object>; readonly workers?: ReadonlyArray<object> }, gone?: string) =>
  vi.stubGlobal("fetch", (url: string) => {
    const { pathname } = new URL(url, "http://workbench");
    const answers: Record<string, object> = { "/v1/providers": { providers, ...says }, "/v1/workers": { workers, ...says }, "/v1/approvals": { approvals: [] } };
    return Promise.resolve(pathname === gone ? Response.json({ error: "Restarting" }, { status: 503 }) : Response.json(answers[pathname] ?? { ok: true }));
  });

// Each of these puts something new above the settings, and once that made them anew, with nothing typed in them.
it.each([
  { news: "the providers can't be read again", happens: () => answering({}, "/v1/providers"), says: "The providers could not be read" },
  { news: "the last worker went away", happens: () => answering({ workers: [] }), says: "No worker is connected" },
  { news: "its limits are known", happens: () => answering({ providers: providers.map((provider) => ({ ...provider, remaining: limitsLeft([WEEKLY]) })) }), says: "What is left of its subscription" },
])("keeps the field that a person types a key in when $news", ({ happens, says }) => {
  answering({});
  return inWorkbench("/settings/providers?provider=openrouter", (play) =>
    Effect.gen(function* () {
      yield* play.type(key, "half-a-k");
      const field = play.root.get(key);
      happens();
      yield* play.click(button("Refresh"));
      yield* play.expect(Locator.text(says)).toExist();
      yield* play.expect(key).toHaveValue("half-a-k");
      // Another field in its place would not have the focus.
      expect(play.root.get(key) === field).toBe(true);
    }),
  );
});

// The browser keeps what a page held for its back button: the key was kept there in the clear, and shown again.
it("forgets a key that was typed for a provider once another one is chosen, also after the back button", () => {
  answering({});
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
