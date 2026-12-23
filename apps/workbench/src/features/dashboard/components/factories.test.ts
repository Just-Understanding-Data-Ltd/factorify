import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { navigatePush, WorkbenchRoute } from "../../../lib/routes";
import { link } from "../../../testing";
import { article, runRow, waitingRun } from "../../../testing/fixtures";
import { FactoryShape } from "./factories";

const { attr, text } = Locator;

describe("the latest run of a factory", () => {
  const shape = () => HtmlScene.start(FactoryShape, { factoryId: "articles", now: Date.parse("2026-12-23T12:00:00Z") });
  const run = runRow({ ...waitingRun.run, created_at: "2026-12-23T03:00:00Z" });

  it("is drawn step by step, with the way to its page", () => {
    shape()
      .loaded("shape", { latest: { run, entries: article } })
      .expect(attr("data-graph-node")).toHaveCount(5)
      .expect(text("9 hours ago")).toExist()
      .click(link("How tides work"))
      .expectHas(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId: run.id }, search: {} })));
  });

  it("is missed in words while there is none", () => {
    shape().loaded("shape", { latest: null }).expect(text("No run of its workflow yet. The first one will show its steps.")).toExist();
  });
});
