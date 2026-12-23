/** A factory whose review page can't be loaded, with the workbench as it runs. */
import { Effect } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { afterEach, expect, it, vi } from "vitest";
import { button, inWorkbench, stubControlPlane } from "../../testing";

vi.mock("../../../../../verticals/example/review/example-editorial", () => Promise.reject(new Error("Out of date")));

afterEach(() => vi.unstubAllGlobals());

it("reviews its runs on the standard page, and says which file is to blame", () => {
  const sent = stubControlPlane([{ run: { id: "tides", title: "Tides", factoryId: "example-editorial" }, show: "The moon pulls the sea." }]);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/verticals\/example\/review\/example-editorial\.ts can't be shown/);
      yield* play.expect(Locator.text("The moon pulls the sea.")).toExist();
      yield* play.click(button(/^Approve/));
      expect(sent).toEqual([{ path: "/v1/approvals/appr_tides/resolve", body: JSON.stringify({ decision: "approved", reviewer: "operator" }) }]);
    }),
  );
});
