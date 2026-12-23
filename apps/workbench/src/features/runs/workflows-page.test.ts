import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { describe, it } from "vitest";
import { refresh } from "../../lib/queries";
import { navigatePush, navigateReplace, openRun, WorkbenchRoute } from "../../lib/routes";
import { button, choice, row } from "../../testing";
import { factories, runsPage } from "../../testing/fixtures";
import { WorkflowsPage } from "./workflows-page";

const { placeholder } = HtmlLocator;
const { Workflows } = WorkbenchRoute;

describe("the workflows", () => {
  const filters = { factory: "articles", status: "failed", q: "tide", rootsOnly: "true" };
  const ordered = { ...filters, sort: "run", dir: "asc" };
  const later = { ...ordered, cursor: "c1" };
  const open = (props: Partial<typeof later> = {}) => HtmlScene.start(WorkflowsPage, props).loaded("factories", factories).loaded("runs", runsPage);

  it("lists each run with what it took, and opens one", () => {
    open().expect(row("Tides")).toHaveText(/run_1.*articles.*draft-1.*1m 0s · \$0\.00/);
    open().click(row("Moons")).expectHas(openRun("run_2"));
    open().click(button("Refresh")).expectHas(refresh("workflows"));
  });

  it("keeps the other filters and the order when one changes, and starts again at the first page", () => {
    open(later).change(choice("clips"), "clips").expectHas(navigatePush(Workflows({ search: { ...ordered, factory: "clips" } })));
    open(later).change(choice("passed"), "passed").expectHas(navigatePush(Workflows({ search: { ...ordered, status: "passed" } })));
    open(later).type(placeholder("Search Run ID, title, or step..."), " moon ").expectHas(navigateReplace(Workflows({ search: { ...ordered, q: " moon " } })));
    const { rootsOnly: _, ...withChildren } = ordered;
    open(later).click(button("Without Child Runs")).expectHas(navigatePush(Workflows({ search: withChildren })));
    open(withChildren).click(button("With Child Runs")).expectHas(navigatePush(Workflows({ search: ordered })));
  });

  it("goes on by cursor and back the way it came, and orders by a column", () => {
    const next = { ...ordered, cursor: "after-run_2" };
    const turned = (from: typeof later | typeof ordered) =>
      open(from).click(button("Next")).keepPending(navigatePush(Workflows({ search: next }))).props(next).loaded("runs", runsPage);
    turned(later).click(button("Previous")).expectHas(navigatePush(Workflows({ search: later })));
    // The browser's own buttons change the address alone.
    turned(ordered).props(ordered).loaded("runs", runsPage).expect(button("Previous")).toBeDisabled();
    open(later).click(button("First page")).expectHas(navigatePush(Workflows({ search: ordered })));
    open(filters).click(button("Started")).expectHas(navigateReplace(Workflows({ search: { ...filters, sort: "started", dir: "asc" } })));
  });
});
