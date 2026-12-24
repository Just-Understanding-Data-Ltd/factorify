import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { WorkbenchApiError } from "../../lib/errors";
import { refresh } from "../../lib/queries";
import { navigatePush, navigateReplace, WorkbenchRoute } from "../../lib/routes";
import { anyAnswer, button, choice, escaped, link, row } from "../../testing";
import { busy, factories, runRow, runsPage } from "../../testing/fixtures";
import { PushCsvCommand } from "./queries";
import { QueuePage } from "./queue-page";

const { inside, text } = Locator;
const { label, placeholder, role } = HtmlLocator;
const { Queue } = WorkbenchRoute;

describe("the queue", () => {
  const filters = { bucket: "queued", stage: "draft-1", factory: "articles", q: "tide" };
  const ordered = { ...filters, sort: "run", dir: "asc" };
  const later = { ...ordered, cursor: "c1" };
  const open = (props: Partial<typeof later> = {}) => HtmlScene.start(QueuePage, props).loaded("factories", factories).loaded("runs", runsPage);

  it("lists where each run stands, with links to it and to its review", () => {
    open().expect(row("Tides")).toHaveText(/Articles\s*passed\s*81\/100/).expect(text("Showing 2 of 40 runs")).toExist();
    open().expect(link("Moons")).toHaveAttribute("href", "/workflows/run_2").expect(link("Review it").pipe(inside(row("Moons")))).toHaveAttribute("href", "/annotate/run_2");
    open().click(button("Refresh")).expectHas(refresh("queue"));
  });

  it("has a tab for each way a run can stand, and opens on those that wait for you", () => {
    const tabs = role("group", { name: "Where they stand" });
    open().expect(tabs).toHaveText(/^\s*Waiting for you\s*Running\s*Queued or waiting\s*Paused or failed\s*Passed\s*All\s*$/)
      .expect(button("Waiting for you")).toHaveAttribute("aria-pressed", "true").expect(button("Queued or waiting")).toHaveAttribute("aria-pressed", "false");
    open({ bucket: "queued" }).expect(button("Waiting for you")).toHaveAttribute("aria-pressed", "false").expect(button("Queued or waiting")).toHaveAttribute("aria-pressed", "true");
  });

  it("offers no review of a run that is still being made", () => {
    const standing = (status: string) => open().loaded("runs", { ...runsPage, runs: [runRow({ id: "run_3", title: "Winds", status })] }).expect(link("Review it"));
    standing("queued").toBeAbsent();
    standing("running").toBeAbsent();
    standing("waiting-human-review").toExist();
    standing("passed").toExist();
  });

  it("says that nothing is there in the words of the tab", () => {
    const empty = (props: Partial<typeof later>) => open(props).loaded("runs", { ...runsPage, runs: [], totalCount: 0 });
    empty({}).expect(text("Nothing waits for you")).toExist();
    empty({ bucket: "queued" }).expect(text("No run is queued or waiting")).toExist();
    empty({ bucket: "queued", q: "moon" }).expect(text("No run matches these filters")).toExist();
  });

  it("keeps the other filters and the order when one changes, and starts again at the first page", () => {
    open(later).click(button("Passed")).expectHas(navigatePush(Queue({ search: { ...ordered, bucket: "passed" } })));
    open(later).change(choice("clips"), "clips").expectHas(navigatePush(Queue({ search: { ...ordered, factory: "clips" } })));
    const { factory: _, ...anyFactory } = ordered;
    open(later).change(choice("clips"), "").expectHas(navigatePush(Queue({ search: anyFactory })));
    open().change(choice("clips"), "clips").expectHas(navigatePush(Queue({ search: { bucket: "human-approval", factory: "clips" } })));
    open(later).type(placeholder("Search by title, step or id"), " moon ").expectHas(navigateReplace(Queue({ search: { ...ordered, q: " moon " } })));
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
      .expect(text("Busy")).toExist().click(button("Try again")).expectHas(refresh("queue"));
  });

  // One read that failed took the whole list away, with the place in it.
  it("keeps the runs when they could not be read again, and says so above them", () => {
    open().loadFailed("runs", busy)
      .expect(row("Tides")).toExist().expect(role("alert")).toHaveText(/could not be read again: Busy/)
      .click(button("Try again")).expectHas(refresh("queue"))
      .loaded("runs", { ...runsPage, runs: [], totalCount: 0 }).expect(role("alert")).toBeAbsent()
      .loadFailed("runs", busy).expect(text("Nothing waits for you")).toExist().expect(role("alert")).toExist();
  });

  describe("starting runs from a CSV", () => {
    const start = button("Start the runs");
    const form = role("dialog", { name: "Start runs from a CSV" });
    const pushed = (factoryId: string) => PushCsvCommand.make({ queueId: "default", factoryId, csv: "title\nOne" }).pipe(anyAnswer);
    const opened = (props: Partial<typeof later> = {}) => open(props).click(button("Start runs from a CSV"));
    const typed = (props: Partial<typeof later> = {}) => opened(props).type(label("Lines"), "title\nOne");
    const answer = { ok: true, enqueued: ["run_7", "run_8"], skippedDuplicates: 1, duplicateRunIds: ["run_1"] } as const;

    it("takes the factory that is picked", () => {
      typed().change(inside(form, label("Factory")), "clips").click(start).expectHas(pushed("clips"));
    });

    // It once went to the example factory, whatever was installed.
    it("takes the one the list is filtered to while none is picked, else the first", () => {
      typed().expect(inside(form, label("Factory"))).toHaveValue("articles").click(start).expectHas(pushed("articles"));
      typed({ factory: "clips" }).click(start).expectHas(pushed("clips"));
      typed().loadFailed("factories", busy).click(start).expectHas(pushed("articles"));
      typed().loaded("factories", []).expect(start).toBeDisabled();
    });

    it("needs a line under the names of the columns", () => {
      opened().expect(start).toBeDisabled().type(label("Lines"), "title,topic\n").expect(start).toBeDisabled().type(label("Lines"), "title\nOne").expect(start).toBeDisabled(false);
    });

    it("says how many runs it started, and how many were there already", () => {
      typed().click(start).resolve(PushCsvCommand, answer)
        .sent(ToastProvider, toast.success({ id: "queue-csv", title: "2 runs queued", description: "1 line was left out: a run with its title and input is there already." }))
        .expect(form).toBeAbsent();
      typed().click(start).resolve(PushCsvCommand, { ...answer, enqueued: ["run_7"], skippedDuplicates: 0, duplicateRunIds: [] })
        .sent(ToastProvider, toast.success({ id: "queue-csv", title: "1 run queued" }));
    });

    // They were thrown away with the lines that had been sent.
    it("keeps the lines that were typed while the others were sent", () => {
      const sent = () => typed().click(start).keepPending(PushCsvCommand);
      sent().type(label("Lines"), "title\nOne\nTwo\nThree").resolve(PushCsvCommand, answer).expect(form).toExist().expect(label("Lines")).toHaveValue("title\nTwo\nThree").expect(start).toBeDisabled(false);
      // What was sent has been changed, so nobody can tell which lines are new. One that was sent starts no second run.
      sent().type(label("Lines"), "title\nOnes").resolve(PushCsvCommand, answer).expect(label("Lines")).toHaveValue("title\nOnes");
      sent().type(label("Lines"), "title\nOne\n").resolve(PushCsvCommand, answer).expect(form).toBeAbsent();
    });

    it("stays open with what was typed when no run was started, and says why", () => {
      typed().click(start).resolve(PushCsvCommand, { ...answer, enqueued: [], skippedDuplicates: 1 })
        .expect(form).toHaveText(/A run with the title and input of each line is there already\./).expect(label("Lines")).toHaveValue("title\nOne");
      typed().click(start).fail(PushCsvCommand, new WorkbenchApiError({ status: 400, message: "topic: Missing key", path: "/v1/queues/default/push-csv" }))
        .expect(form).toHaveText(/topic: Missing key/).expect(start).toBeDisabled(false).type(label("Lines"), "title\nTwo").expect(text("topic: Missing key")).toBeAbsent();
    });

    // Whoever closed it meanwhile never heard that no run was started.
    it("stays until there is an answer, however somebody tries to leave it", () => {
      typed().click(start).keepPending(PushCsvCommand).expect(button("Starting...")).toHaveAttribute("aria-disabled", "true").expect(button("Cancel")).toBeDisabled().expect(button("Close")).toBeDisabled()
        .childEmit(...escaped).expect(form).toExist()
        .fail(PushCsvCommand, busy).expect(form).toHaveText(/Busy/).childEmit(...escaped).expect(form).toBeAbsent();
    });
  });
});
