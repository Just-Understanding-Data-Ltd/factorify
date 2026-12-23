/** A reviewer at work, with the workbench as it runs. */
import { Effect } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchRoute } from "../../lib/routes";
import { button, inWorkbench, stubControlPlane } from "../../testing";

afterEach(() => vi.unstubAllGlobals());

const underReview = Locator.make("the run under review", (root) => Locator.all(root, Locator.tag("header")).slice(-1));

it("goes through the runs that wait, each on the page of its factory", () => {
  const sent = stubControlPlane([
    { run: { id: "tides", title: "Tides", factoryId: "example-editorial" }, review: { steps: ["research", "draft"], sendsBackTo: "draft" }, show: "The moon pulls the sea." },
    { run: { id: "moons", title: "Moons", factoryId: "letters" }, show: "Dear moon" },
  ]);
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(underReview).toHaveText(/Tides.*1 of 2/);
      expect(yield* Router.currentRoute(WorkbenchRoute)).toMatchObject({ _tag: "AnnotateRun", params: { runId: "tides" } });

      yield* play.click(button("4"));
      yield* play.click(button("filler"));
      yield* play.type(HtmlLocator.label("Note"), "Say why the sea bulges twice");
      yield* play.click(button(/^Send back/));
      expect(sent).toEqual([
        {
          path: "/v1/approvals/appr_tides/resolve",
          body: JSON.stringify({ decision: "rewind", reviewer: "operator", rewindToStage: "draft", note: "Say why the sea bulges twice", data: { clarity: 4, faults: ["filler"] } }),
        },
      ]);

      yield* play.expect(underReview).toHaveText(/Moons.*1 of 1/);
      yield* play.expect(Locator.text("Sent back")).toExist();
      yield* play.expect(Locator.text("Clarity")).toBeAbsent();
      yield* play.expect(HtmlLocator.label("Note")).toHaveValue("");
      yield* play.click(button(/^Approve/));
      expect(sent.at(-1)).toEqual({ path: "/v1/approvals/appr_moons/resolve", body: JSON.stringify({ decision: "approved", reviewer: "operator" }) });
    }),
  );
});

it("stays with the run and confirms the answer when the list was opened anew", () => {
  stubControlPlane([{ run: { id: "tides", title: "Tides", factoryId: "letters" } }]);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.click(HtmlLocator.role("link", { name: "Review" }));
      expect(yield* Router.currentRoute(WorkbenchRoute)).toMatchObject({ _tag: "AnnotateRun", params: { runId: "tides" } });
      yield* play.click(button(/^Approve/));
      yield* play.expect(Locator.text("Approved")).toExist();
      yield* play.expect(underReview).toHaveText(/Tides/);
    }),
  );
});

it("keeps what a reviewer has filled in while the settings of the page are saved", () => {
  stubControlPlane([{ run: { id: "tides", title: "Tides", factoryId: "example-editorial" } }]);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("4"));
      yield* play.type(HtmlLocator.label("Note"), "Half a thought");
      yield* play.click(button("Page settings"));
      yield* play.click(button("Save"));
      yield* play.expect(Locator.text("Page settings saved")).toExist();
      yield* play.expect(button("Save")).toBeAbsent();
      yield* play.expect(HtmlLocator.label("Note")).toHaveValue("Half a thought");
      yield* play.expect(button("4")).toHaveAttribute("aria-pressed", "true");
    }),
  );
});

it("compares two results of one title without saying which is which, and goes on once both are decided", () => {
  const settings = { mode: "blind-comparison" } as const;
  const sent = stubControlPlane([
    { run: { id: "warm", title: "Tides", factoryId: "letters" }, show: "The moon pulls the sea.", settings },
    { run: { id: "cold", title: "Tides", factoryId: "letters" }, show: "The sea is pulled.", settings },
    { run: { id: "moons", title: "Moons", factoryId: "letters" }, show: "Dear moon", settings },
  ]);
  const secret = [Locator.text("the settings of warm"), Locator.text("the settings of cold")];
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(HtmlLocator.role("region", { name: "A" })).toHaveText(/The moon pulls the sea\./);
      yield* play.expect(HtmlLocator.role("region", { name: "B" })).toHaveText(/The sea is pulled\./);
      for (const which of secret) yield* play.expect(which).toBeAbsent();

      yield* play.type(HtmlLocator.label("Note on B"), "Says it backwards");
      yield* play.click(button(/^A/));
      for (const which of secret) yield* play.expect(which).toExist();
      yield* play.expect(underReview).toHaveText(/Tides/);

      yield* play.click(button("Approve A and reject B"));
      yield* play.expect(underReview).toHaveText(/Moons.*1 of 1/);
      yield* play.expect(Locator.text("Dear moon")).toExist();
      expect(sent).toEqual([
        { path: "/v1/comparisons", body: JSON.stringify({ runId: "warm", withRunId: "cold" }) },
        { path: "/v1/comparisons/cmp_1/answer", body: JSON.stringify({ better: "a", b: { note: "Says it backwards" }, reviewer: "operator" }) },
        { path: "/v1/approvals/appr_warm/resolve", body: JSON.stringify({ decision: "approved", reviewer: "operator" }) },
        { path: "/v1/approvals/appr_cold/resolve", body: JSON.stringify({ decision: "rejected", reviewer: "operator" }) },
      ]);
    }),
  );
});
