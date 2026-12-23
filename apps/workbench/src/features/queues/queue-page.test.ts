import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { refresh } from "../../lib/queries";
import { navigatePush, navigateReplace, WorkbenchRoute } from "../../lib/routes";
import { anyAnswer, button, choice, link, row } from "../../testing";
import { busy, factories, runsPage } from "../../testing/fixtures";
import { PushCsvCommand } from "./queries";
import { QueuePage } from "./queue-page";

const { inside, tag, text } = Locator;
const { placeholder } = HtmlLocator;
const { Queue } = WorkbenchRoute;

describe("the queue", () => {
  const filters = { bucket: "queued", stage: "draft-1", factory: "articles", q: "tide" };
  const ordered = { ...filters, sort: "run", dir: "asc" };
  const later = { ...ordered, cursor: "c1" };
  const open = (props: Partial<typeof later> = {}) => HtmlScene.start(QueuePage, props).loaded("factories", factories).loaded("runs", runsPage);

  it("lists where each run stands, with links to it and to its review", () => {
    open().expect(row("Tides")).toHaveText(/Articles.*passed.*draft-1.*81\/100/).expect(text("Showing 2 of 40 runs")).toExist();
    open().expect(link("Moons")).toHaveAttribute("href", "/workflows/run_2").expect(link("Review it").pipe(inside(row("Moons")))).toHaveAttribute("href", "/annotate/run_2");
    open().click(button("Refresh")).expectHas(refresh("queue"));
  });

  it("keeps the other filters and the order when one changes, and starts again at the first page", () => {
    open(later).click(button("Passed")).expectHas(navigatePush(Queue({ search: { ...ordered, bucket: "passed" } })));
    open(later).change(choice("clips"), "clips").expectHas(navigatePush(Queue({ search: { ...ordered, factory: "clips" } })));
    const { factory: _, ...anyFactory } = ordered;
    open(later).change(choice("clips"), "").expectHas(navigatePush(Queue({ search: anyFactory })));
    open().change(choice("clips"), "clips").expectHas(navigatePush(Queue({ search: { bucket: "human-approval", factory: "clips" } })));
    open(later).type(placeholder("Filter by Run ID, title, or step..."), " moon ").expectHas(navigateReplace(Queue({ search: { ...ordered, q: " moon " } })));
  });

  it("goes on by cursor and back the way it came, and orders by a column", () => {
    const next = { ...ordered, cursor: "after-run_2" };
    const turned = (from: typeof later | typeof ordered) =>
      open(from).click(button("Next")).keepPending(navigatePush(Queue({ search: next }))).props(next).loaded("runs", runsPage);
    turned(later).click(button("Previous")).expectHas(navigatePush(Queue({ search: later })));
    turned(ordered).click(button("Previous")).expectHas(navigatePush(Queue({ search: ordered })));
    open(later).click(button("First page")).expectHas(navigatePush(Queue({ search: ordered })));
    open(filters).click(button("Status")).expectHas(navigateReplace(Queue({ search: { ...filters, sort: "status", dir: "asc" } })));
    open(later).click(button("Run")).expectHas(navigateReplace(Queue({ search: { ...later, dir: "desc" } })));
  });

  it("offers to try again when the runs could not be read", () => {
    HtmlScene.start(QueuePage, {}).loaded("factories", factories).loadFailed("runs", busy)
      .expect(text("Busy")).toExist().click(button("Retry")).expectHas(refresh("queue"));
  });

  describe("take a batch", () => {
    const pushed = (factoryId: string) => PushCsvCommand.make({ queueId: "default", factoryId, csv: "title\nOne" }).pipe(anyAnswer);
    const typed = (props: Partial<typeof later> = {}) => open(props).click(button("Bulk CSV Push")).type(tag("textarea"), "title\nOne");

    it("for the factory that is picked", () => {
      typed().change(choice("clips"), "clips").click(button("Push Batch")).expectHas(pushed("clips"));
    });

    // It once went to the example factory, whatever was installed.
    it("for the one the list is filtered to while none is picked, else for the first", () => {
      typed().expect(choice("clips")).toHaveValue("articles").click(button("Push Batch")).expectHas(pushed("articles"));
      typed({ factory: "clips" }).click(button("Push Batch")).expectHas(pushed("clips"));
      typed().loadFailed("factories", busy).click(button("Push Batch")).expectHas(pushed("articles"));
      typed().loaded("factories", []).expect(button("Push Batch")).toBeDisabled();
    });
  });
});
