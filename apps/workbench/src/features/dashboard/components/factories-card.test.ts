import { Schema } from "effect";
import { Html } from "effect/ui/html";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import type { FactoryRow } from "../../../lib/types";
import { Answered, button } from "../../../testing";
import { article, factoryRow, runRow, waitingRun } from "../../../testing/fixtures";
import { FactoriesCard, FactoryShape } from "./factories-card";

const { attr, text } = Locator;

describe("the factories card", () => {
  const card = (rows: ReadonlyArray<FactoryRow>) =>
    HtmlScene.start(
      Html.component({ name: "Card", model: Schema.Struct({}), message: Answered }).make({
        init: () => ({}),
        update: ($) => $,
        view: (h) => FactoriesCard(h, { factories: rows }),
      }),
      {},
    );

  it("names a factory's workflow and version, or says that it has none", () => {
    card([
      factoryRow("articles", { workflow_name: "article", workflow_version: 2 }),
      factoryRow("clips"),
    ])
      .expect(attr("data-factory", "articles")).toHaveText(/workflow article@2/)
      .expect(attr("data-factory", "clips")).toHaveText(/No workflow, so it can take no runs/);
  });

  it("draws a workflow's latest run, which opens on a click, and says so when there is none", () => {
    const shape = () => HtmlScene.start(FactoryShape, { factoryId: "articles" });
    shape()
      .loaded("shape", { latest: { run: runRow(waitingRun.run), entries: article } })
      .expect(attr("data-graph-node")).toHaveCount(5)
      .expect(button("How tides work")).toExist();
    shape().loaded("shape", { latest: null }).expect(text("No run of its workflow yet. The first one will show its shape.")).toExist();
  });
});
