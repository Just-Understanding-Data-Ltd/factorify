/** A run's page, with the workbench as it runs. */
import { Effect } from "effect";
import { Locator } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import { button, inWorkbench, stubControlPlane } from "../../testing";

const { attr, text } = Locator;
const step = (name: string) => attr("data-graph-node", name);
const row = (key: string) => attr("data-entry", key);
const graph = button("Graph");

const tides = { run: { id: "tides", title: "Tides", factoryId: "letters" }, review: { name: "approve", steps: ["research", "draft"] }, show: "The moon pulls the sea." };
const moons = { ...tides, run: { id: "moons", title: "Moons", factoryId: "letters" }, show: "Dear moon" };

it("opens a step from the graph, and marks in the graph what is opened in the list", () => {
  stubControlPlane([tides]);
  return inWorkbench("/workflows/tides", (play) =>
    Effect.gen(function* () {
      yield* play.expect(step("draft")).toHaveAttribute("aria-pressed", "false");
      yield* play.click(step("draft"));
      yield* play.expect(text("draft done")).toExist();
      yield* play.expect(step("draft")).toHaveAttribute("aria-pressed", "true");
      yield* play.click(row("research@1"));
      yield* play.expect(step("research")).toHaveAttribute("aria-pressed", "true");
      yield* play.expect(step("draft")).toHaveAttribute("aria-pressed", "false");
    }),
  );
});

const review = button("Review it");

it("leads to the review that a run waits for, and back to the run once that is answered", () => {
  const sent = stubControlPlane([tides]);
  return inWorkbench("/workflows/tides", (play) =>
    Effect.gen(function* () {
      yield* play.expect(text("Your review of the text")).toExist();
      yield* play.expect(text("The moon pulls the sea.")).toExist();
      yield* play.click(review);
      yield* play.expect(text("Review approve")).toExist();
      yield* play.click(button(/^Approve/));
      yield* play.expect(row("draft@3")).toExist();
      yield* play.expect(review).toBeAbsent();
      expect(sent.map(({ path }) => path)).toEqual(["/v1/approvals/appr_tides/resolve"]);
    }),
  );
});

it("goes on to the next run that waits, when there is one", () => {
  stubControlPlane([tides, moons]);
  return inWorkbench("/workflows/tides", (play) =>
    Effect.gen(function* () {
      yield* play.click(review);
      yield* play.expect(text("The moon pulls the sea.")).toExist();
      yield* play.click(button(/^Approve/));
      yield* play.expect(text("Dear moon")).toExist();
      yield* play.expect(button(/^Approve/)).toExist();
    }),
  );
});

/** Opens the page of a run, sees whether its graph is there, and folds it away or out again. */
const foldOn = (runId: string, steps: { readonly before: number; readonly after: number }) =>
  inWorkbench(`/workflows/${runId}`, (play) =>
    Effect.gen(function* () {
      yield* play.expect(attr("data-graph-node")).toHaveCount(steps.before);
      yield* play.click(graph);
      yield* play.expect(attr("data-graph-node")).toHaveCount(steps.after);
    }),
  );

it("keeps the graph folded away in this browser, for the next run too", async () => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value) });
  stubControlPlane([tides, moons]);
  await foldOn("tides", { before: 3, after: 0 });
  await foldOn("moons", { before: 0, after: 3 });
  await foldOn("tides", { before: 3, after: 0 });
});

it("folds the graph away also where the browser keeps nothing", () => {
  vi.stubGlobal("localStorage", undefined);
  stubControlPlane([tides]);
  return foldOn("tides", { before: 3, after: 0 });
});
