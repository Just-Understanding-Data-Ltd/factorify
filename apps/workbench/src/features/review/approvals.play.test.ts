/** Who decides which factories stop for them, with the workbench as it runs. */
import { Effect } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it, vi } from "vitest";
import type { ApprovalRow } from "../../lib/types";
import { button, inWorkbench } from "../../testing";
import { factoryRow } from "../../testing/fixtures";

const { attr, inside } = Locator;
const { role } = HtmlLocator;
const always = { mode: "needs_human_approve", minScore: null } as const;
const never = { mode: "review_after", minScore: null } as const;
const from88 = { mode: "auto_approve", minScore: 88 } as const;
const by = (rule: typeof always | typeof never | typeof from88) => ({ approval: { ...rule, isChosen: false, byCode: rule } });
const waits = (factory: string): ApprovalRow => ({
  id: `appr_${factory}`, run_id: `run_${factory}`, factory_id: factory, gate_id: "cut", mode: "needs_human_approve", status: "pending", decision: null, reviewer: null, note: null, rewind_to_stage: null, created_at: "2026-12-21T07:00:00Z", resolved_at: null, annotation_id: null,
});

/** Answers for these factories, each with a run that waits. From `goesAway` on, the factories cannot be read. */
const stubFactories = (rules: Readonly<Record<string, ReturnType<typeof by>>>) => {
  const factories = new Map(Object.entries(rules));
  const waiting = new Set(factories.keys());
  let isAway = false;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url, "http://workbench");
    const [, factoryId = "", what] = /^\/v1\/factories\/([^/]+)\/approval(\/apply)?$/.exec(pathname) ?? [];
    if (init?.method === "POST" || init?.method === "PUT") {
      if (what === undefined) factories.set(factoryId, by(never));
      else waiting.delete(factoryId);
      return Promise.resolve(Response.json(what === undefined ? { ok: true, factoryId, ...by(never), waiting: 1 } : { ok: true, factoryId, wentOn: 1, waiting: 0 }));
    }
    if (pathname === "/v1/factories")
      return Promise.resolve(isAway ? Response.json({ error: "Restarting" }, { status: 503 }) : Response.json({ factories: [...factories].map(([id, rule]) => factoryRow(id, rule)), rubrics: [] }));
    return Promise.resolve(Response.json(pathname === "/v1/approvals" ? { approvals: [...waiting].map(waits) } : { alerts: [] }));
  });
  return { goesAway: () => void (isAway = true) };
};

const card = (factoryId: string) => attr("data-factory", factoryId);
const heading = role("heading", { name: "Approvals" });
const letGo = (factoryId: string) => button("Let them go on").pipe(inside(card(factoryId)));

// The button that was pressed goes with the runs, and the focus once went with it: the next Tab began at the top of the page.
it("goes on to the next factory whose runs wait, and to the title once none is left", () => {
  stubFactories({ films: by(never), notes: by(never), clips: by(never) });
  return inWorkbench("/settings/approvals", (play) =>
    Effect.gen(function* () {
      yield* play.click(letGo("notes"));
      yield* play.expect(letGo("notes")).toBeAbsent();
      yield* play.expect(card("clips")).toBeFocused();
      yield* play.click(letGo("clips"));
      yield* play.expect(card("films")).toBeFocused();
      yield* play.click(letGo("films"));
      yield* play.expect(heading).toBeFocused();
    }),
  );
});

it("goes on to what else can be done with all factories, and to the title once that is nothing", () => {
  stubFactories({ films: by(never), slides: by(always) });
  const rest = HtmlLocator.role("group", { name: "All factories" });
  return inWorkbench("/settings/approvals", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("Never wait for me"));
      yield* play.expect(button("Never wait for me")).toBeAbsent();
      yield* play.expect(rest).toBeFocused();
      yield* play.click(button("Let them all go on"));
      yield* play.expect(rest).toBeAbsent();
      yield* play.expect(heading).toBeFocused();
    }),
  );
});

it("keeps a score that is being typed while the factories cannot be read again", () => {
  const server = stubFactories({ films: by(from88), slides: by(always) });
  const score = role("textbox");
  return inWorkbench("/settings/approvals", (play) =>
    Effect.gen(function* () {
      yield* play.type(score, "7");
      yield* play.focus(score);
      server.goesAway();
      yield* play.click(button("Never").pipe(inside(card("slides"))));
      yield* play.expect(role("alert")).toHaveText(/could not be read again: Restarting/);
      yield* play.expect(score).toHaveValue("7");
      yield* play.focus(score);
      yield* play.expect(score).toBeFocused();
    }),
  );
});
