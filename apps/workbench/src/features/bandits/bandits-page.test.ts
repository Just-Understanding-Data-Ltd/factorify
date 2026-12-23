import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { refresh } from "../../lib/queries";
import { navigateReplace, WorkbenchRoute } from "../../lib/routes";
import { anyAnswer, button, row } from "../../testing";
import { armRow, banditsData, busy, factories, nobodySaidAnything } from "../../testing/fixtures";
import { BanditsPage } from "./bandits-page";
import { SampleBanditCommand } from "./queries";

const { text } = Locator;
const { placeholder } = HtmlLocator;
const { Bandits } = WorkbenchRoute;

describe("the arms", () => {
  const data = banditsData([armRow(), armRow({ id: "arm-2", slug: "warm", role: "explore", reward_sum: 3 })]);
  const said = { ...nobodySaidAnything, total: 8, alignment: { ...nobodySaidAnything.alignment, cohensKappa: 0.61, totalPairs: 8, agreementRate: 0.75 } };
  const open = (props: { readonly factory?: string | undefined; readonly q?: string; readonly page?: string } = {}) =>
    HtmlScene.start(BanditsPage, { factory: "articles", ...props }).loaded("data", data).loaded("factories", factories).loaded("annotations", said).loaded("providers", []);

  it("show how each does, by any word of the arm", () => {
    open().expect(row("dry")).toHaveText(/baseline.*active.*\(2\.0, 3\.0\).*40\.0% \[0-100%\]/).expect(text("2 arms")).toExist();
    open({ q: "EXPLORE" }).expect(row("dry")).toBeAbsent().expect(row("warm")).toExist().expect(text("2 arms")).toExist();
    open({ page: "2" }).type(placeholder("Filter workflow & model arms by slug, factory, role..."), "x").expectHas(navigateReplace(Bandits({ search: { factory: "articles", q: "x" } })));
    open({ page: "2" }).click(button("Trials")).expectHas(navigateReplace(Bandits({ search: { factory: "articles", sort: "trials", dir: "asc" } })));
  });

  // They once drew an arm of the first factory, whatever the table was filtered to.
  it("are drawn for the factory the page is filtered to, else for the first", () => {
    const sampled = (factoryId: string) => SampleBanditCommand.make({ factoryId }).pipe(anyAnswer);
    open({ factory: "clips" }).click(button("Sample Thompson")).expectHas(sampled("clips"));
    open({ factory: undefined }).click(button("Sample Thompson")).expectHas(sampled("articles"));
    open({ factory: undefined }).loaded("factories", []).expect(button("Sample Thompson")).toBeDisabled();
  });

  it("are shown also when the annotations could not be read, without how often the judge agrees with people", () => {
    open().expect(text("Human-vs-AI kappa: 0.61 (8 paired annotations, 75% agreement).")).toExist();
    HtmlScene.start(BanditsPage, {}).loaded("data", data).loaded("factories", factories).loaded("providers", []).loadFailed("annotations", busy)
      .expect(row("dry")).toExist().expect(text("Human-vs-AI kappa: -.")).toExist();
  });

  it("are read again at any time", () => {
    open().click(button("Refresh")).expectHas(refresh("all"));
  });

  // Without the factories no arm can be drawn, so reading only the arms again would not be enough.
  it("are read again together with the factories and the annotations when they could not be read", () => {
    HtmlScene.start(BanditsPage, {}).loadFailed("data", busy).loadFailed("factories", busy).loadFailed("annotations", busy).loaded("providers", [])
      .click(button("Retry")).expectHas(refresh("all"));
  });
});
