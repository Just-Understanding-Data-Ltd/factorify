/** The pages that list things: what a row says, and that search, order and page live in the address. */
import { describe, expect, it } from "vitest";
import type { Annotation, Contest } from "@factorify/sdk/protocol";
import { Command } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { WorkbenchApiError } from "./lib/errors";
import type { AuditRow, FactoryEventRow, SessionRow } from "./lib/types";
import { AnnotationsPage } from "./features/review/annotations-page";
import { BanditsPage } from "./features/bandits/bandits-page";
import { AuditPage, EventsPage, SessionsPage } from "./features/ops/ops-pages";
import { QueuePage } from "./features/queues/queue-page";
import { WorkflowsPage } from "./features/runs/workflows-page";
import { SampleBanditCommand } from "./features/bandits/queries";
import { PushCsvCommand } from "./features/queues/queries";
import { RefreshTagsCommand } from "./lib/queries";
import type { RefreshScope } from "./lib/tags";
import { navigatePush, navigateReplace, openComparisonPage, WorkbenchRoute } from "./lib/routes";
import { anyAnswer, button, choice } from "./testing";
import { armRow, banditsData, factoryRow, nobodySaidAnything, runRow } from "./testing/fixtures";

const { inside, tag, text } = Locator;
const { placeholder } = HtmlLocator;
const { AnnotateRun, Annotations, Audit, Bandits, Events, Queue, Sessions, WorkflowDetail, Workflows } = WorkbenchRoute;

const row = (words: string) =>
  Locator.make(`the row of ${words}`, (root) => Locator.all(root, tag("tr")).filter((tr) => Locator.textOf(tr).includes(words)));
const inspect = (runId: string) => navigatePush(WorkflowDetail({ params: { runId }, search: {} }));
const refresh = (scope: RefreshScope) => RefreshTagsCommand.make({ scope }).pipe(Command.asNoop);

const busy = new WorkbenchApiError({ status: 500, message: "Busy", path: "/" });
const factories = [factoryRow("articles"), factoryRow("clips")];
const runs = {
  runs: [
    runRow({ id: "run_1", title: "Tides", current_stage: "draft-1", rubric_score: 81, human_verdict: "good" }),
    runRow({ id: "run_2", title: "Moons", factory_id: "clips", status: "failed" }),
  ],
  nextCursor: "after-run_2",
  hasMore: true,
  totalCount: 40,
};

describe("the queue", () => {
  const filters = { bucket: "queued", stage: "draft-1", factory: "articles", q: "tide" };
  const ordered = { ...filters, sort: "run", dir: "asc" };
  const later = { ...ordered, cursor: "c1" };
  const open = (props: Partial<typeof later> = {}) => HtmlScene.start(QueuePage, props).loaded("factories", factories).loaded("runs", runs);

  it("lists where each run stands, and opens one to review or to inspect", () => {
    open().expect(row("Tides")).toHaveText(/run_1.*articles.*draft-1.*81\/100/).expect(text("Showing 2 of 40")).toExist();
    open().click(button("Review").pipe(inside(row("Moons")))).expectHas(navigatePush(AnnotateRun({ params: { runId: "run_2" }, search: {} })));
    open().click(button("Workflow").pipe(inside(row("Moons")))).expectHas(inspect("run_2"));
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
    const next = navigatePush(Queue({ search: { ...ordered, cursor: "after-run_2" } }));
    open(later).expect(button("Previous")).toBeDisabled().click(button("Next")).keepPending(next).click(button("Previous"))
      .expectHas(navigatePush(Queue({ search: later })));
    open(ordered).click(button("Next")).keepPending(next).click(button("Previous")).expectHas(navigatePush(Queue({ search: ordered })));
    open(filters).click(button("Step")).expectHas(navigateReplace(Queue({ search: { ...filters, sort: "stage", dir: "asc" } })));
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

describe("the workflows", () => {
  const filters = { factory: "articles", status: "failed", q: "tide", rootsOnly: "true" };
  const ordered = { ...filters, sort: "run", dir: "asc" };
  const later = { ...ordered, cursor: "c1" };
  const open = (props: Partial<typeof later> = {}) => HtmlScene.start(WorkflowsPage, props).loaded("factories", factories).loaded("runs", runs);

  it("lists each run with what it took, and opens one", () => {
    open().expect(row("Tides")).toHaveText(/run_1.*articles.*draft-1.*1m 0s · \$0\.0000/);
    open().click(row("Moons")).expectHas(inspect("run_2"));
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
    const next = navigatePush(Workflows({ search: { ...ordered, cursor: "after-run_2" } }));
    open(later).expect(button("Previous")).toBeDisabled().click(button("Next")).keepPending(next).click(button("Previous"))
      .expectHas(navigatePush(Workflows({ search: later })));
    open(filters).click(button("Started")).expectHas(navigateReplace(Workflows({ search: { ...filters, sort: "started", dir: "asc" } })));
  });
});

describe("what people said about runs", () => {
  const said = (id: string, over: Partial<Annotation>): Annotation => ({
    id, runId: "run_1", runTitle: "Tides", factoryId: "articles", verdict: "good", reviewer: "operator", note: null, tags: [], review: null, comparison: null, data: {},
    judgePassed: null, createdAt: "2026-12-21T07:00:00Z", ...over,
  });
  const page = (annotations: ReadonlyArray<Annotation>) => ({
    annotations, total: 40, hasMore: true, nextCursor: "c2", alignment: { ...nobodySaidAnything.alignment, totalPairs: 8, agreementRate: 0.75 },
  });
  const article = said("a1", { note: "Clear", tags: ["great"], data: { clarity: 4, faults: ["filler"] }, judgePassed: false });
  const clip = said("a2", { runId: "run_2", runTitle: "Moons", factoryId: "clips", verdict: "rewind", review: "cut", data: { likeness: 2 }, judgePassed: true });
  const later = { q: "tide", verdict: "good", sort: "when", dir: "asc", cursor: "c1" };
  const { cursor: _, ...ordered } = later;
  const open = (props: Partial<typeof later & { factory: string; run: string; tag: string }> = {}, annotations = [article, clip]) =>
    HtmlScene.start(AnnotationsPage, props).loaded("factories", factories).loaded("contests", []).loaded("page", page(annotations));
  const heading = (name: string) => tag("th").pipe(Locator.and(text(name)));

  it("is one list for every factory, with each page's own fields beside the verdict", () => {
    open()
      .expect(text("40 annotations. The judge agrees with 75% of 8 verdicts.")).toExist()
      .expect(row("Tides")).toHaveText(/articles.*good.*Clear.*great.*clarity.*4.*faults.*filler.*operator.*did not pass/)
      .expect(row("Moons")).toHaveText(/clips.*sent back.*at cut.*likeness.*2.*operator.*passed/)
      .expect(button("clarity")).toBeAbsent();
  });

  it("has a column for each field once all the rows are of one factory", () => {
    open({ factory: "articles" }, [article, said("a3", { data: { clarity: 2 } })])
      .expect(button("clarity")).toExist()
      .expect(button("faults")).toExist()
      .expect(heading("Fields")).toBeAbsent()
      .click(button("clarity"))
      .expectHas(navigateReplace(Annotations({ search: { factory: "articles", sort: "field:clarity", dir: "asc" } })));
  });

  it("is filtered by factory, run, verdict, tag and text, from the first page on", () => {
    open(later).change(choice("clips"), "clips").expectHas(navigatePush(Annotations({ search: { ...ordered, factory: "clips" } })));
    open(later).change(choice("rewind"), "rewind").expectHas(navigatePush(Annotations({ search: { ...ordered, verdict: "rewind" } })));
    open(later).click(button("Show only Moons")).expectHas(navigatePush(Annotations({ search: { ...ordered, run: "run_2" } })));
    open(later).click(button("great")).expectHas(navigatePush(Annotations({ search: { ...ordered, tag: "great" } })));
    open(later).type(HtmlLocator.label("Search notes, tags, fields and runs..."), " moon ").expectHas(navigateReplace(Annotations({ search: { ...ordered, q: " moon " } })));
  });

  it("leads back to the comparison that something was said in", () => {
    open({}, [said("a4", { verdict: "better", comparison: "cmp_1" })]).expect(row("Tides")).toHaveText(/better of two/).click(button("See both")).expectHas(openComparisonPage("cmp_1"));
  });

  it("counts which settings and versions were preferred, and says when that may be chance", () => {
    const contest = (over: Partial<Contest>): Contest => ({ factoryId: "clips", by: "arm", one: "opus", other: "sonnet", oneBetter: 9, otherBetter: 1, same: 0, chance: 0.021, ...over });
    open().expect(text("Which was better")).toBeAbsent();
    open()
      .loaded("contests", [contest({}), contest({ by: "version", one: "1.2.0", other: "1.1.0", oneBetter: 2, otherBetter: 1, same: 3, chance: 1 })])
      .expect(row("opus")).toHaveText(/clips.*opus.*9.*sonnet.*1.*0.*2% of the time/)
      .expect(row("version 1.2.0")).toHaveText(/2.*version 1.1.0.*1.*3.*Too close to tell/);
  });

  it("lets go of a run when another factory is picked, and of any filter by itself", () => {
    open({ factory: "articles", run: "run_1" }, [article]).change(choice("clips"), "clips").expectHas(navigatePush(Annotations({ search: { factory: "clips" } })));
    open({ run: "run_1", tag: "great" }, [article]).click(button("Show every run")).expectHas(navigatePush(Annotations({ search: { tag: "great" } })));
    open({ run: "run_1", tag: "great" }, [article]).click(button("Show every tag")).expectHas(navigatePush(Annotations({ search: { run: "run_1" } })));
  });

  it("goes on by cursor and back the way it came, and opens a run's review", () => {
    const next = navigatePush(Annotations({ search: { ...ordered, cursor: "c2" } }));
    open(later).click(button("Next")).keepPending(next).click(button("Previous")).expectHas(navigatePush(Annotations({ search: later })));
    open().click(button("Moons")).expectHas(navigatePush(AnnotateRun({ params: { runId: "run_2" }, search: {} })));
  });

  it("says whether nobody has said anything, or nothing matches", () => {
    open({}, []).expect(text("Nobody has said anything yet")).toExist();
    open({ tag: "great" }, []).expect(text("No annotation matches")).toExist();
  });
});

it("the lists are searched for the words, without the spaces around them", () => {
  const spaced = { q: " moon " };
  const pages = [HtmlScene.start(QueuePage, spaced), HtmlScene.start(WorkflowsPage, spaced), HtmlScene.start(AnnotationsPage, spaced)];
  for (const { queryInfo } of pages) expect(queryInfo.map(({ args }) => args)).toContainEqual(expect.objectContaining({ search: "moon" }));
});

describe("the logs", () => {
  const event = (id: string, over: Partial<FactoryEventRow>): FactoryEventRow => ({
    event_id: id, schema_version: "1", event_type: "run.created", occurred_at: "2026-12-21T07:00:00Z", source: "cp", actor: "operator",
    trace_id: null, run_id: "run_1", factory_id: null, queue_id: null, stage_id: "draft-1", worker_id: null, session_id: null, payload_json: "{}", ...over,
  });
  const audit = (id: string, over: Partial<AuditRow>): AuditRow => ({
    id, actor: "operator", action: "queue.pause", resource_type: "queue", resource_id: "default", detail_json: "{}", created_at: "2026-12-21T07:00:00Z", ...over,
  });
  const more = { nextCursor: "c2", hasMore: true };
  const events = { events: [event("e1", {}), event("e2", { event_type: "worker.online", actor: "studio", run_id: null })], ...more, countsByType: [] };
  const audits = { items: [audit("a1", {}), audit("a2", { action: "run.create", resource_type: "run", resource_id: "run_1" })], ...more };
  const at = { q: "RUN", cursor: "c1" };

  it("filter by any word of a row, whatever its case, and page by cursor with the search kept", () => {
    const eventsPage = () => HtmlScene.start(EventsPage, at).loaded("page", events);
    eventsPage().expect(text("1 row on this page, and there are more pages")).toExist().expect(row("studio")).toBeAbsent().click(button("run_1 / draft-1")).expectHas(inspect("run_1"));
    eventsPage().type(placeholder("Filter by event type, actor, run..."), "x").expectHas(navigateReplace(Events({ search: { ...at, q: "x" } })));
    eventsPage().click(button("Actor")).expectHas(navigateReplace(Events({ search: { ...at, sort: "actor", dir: "asc" } })));
    eventsPage().click(button("Next")).keepPending(navigatePush(Events({ search: { ...at, cursor: "c2" } }))).click(button("Previous")).expectHas(navigatePush(Events({ search: at })));

    const auditPage = () => HtmlScene.start(AuditPage, at).loaded("page", audits);
    auditPage().expect(row("run.create")).toHaveText(/operator.*run:run_1/).expect(row("queue.pause")).toBeAbsent();
    auditPage().type(placeholder("Filter audit records by action, actor, resource..."), "").expectHas(navigateReplace(Audit({ search: { cursor: "c1" } })));
    auditPage().click(button("Resource")).expectHas(navigateReplace(Audit({ search: { ...at, sort: "resource", dir: "asc" } })));
    auditPage().click(button("Next")).keepPending(navigatePush(Audit({ search: { ...at, cursor: "c2" } }))).click(button("Previous")).expectHas(navigatePush(Audit({ search: at })));
  });

  it("say so when nothing matches or nothing is there", () => {
    const { nextCursor, hasMore } = { nextCursor: null, hasMore: false };
    // Only the page that is open is searched, so the others may still have it.
    HtmlScene.start(EventsPage, { q: "zzz" }).loaded("page", events).expect(text("Nothing on this page matches")).toExist();
    HtmlScene.start(EventsPage, { q: "zzz" }).loaded("page", { ...events, nextCursor, hasMore }).expect(text("No records match")).toExist().expect(text("0 rows on this page")).toExist().expect(text("there are more pages")).toBeAbsent();
    HtmlScene.start(AuditPage, {}).loaded("page", { ...audits, items: [] }).expect(text("No audit records yet")).toExist();
  });
});

describe("the pages that list what happened", () => {
  const title = (words: string) => tag("h1").pipe(Locator.and(text(words)));

  it("say what they are, and can be read again, also after that has failed", () => {
    HtmlScene.start(EventsPage, {}).loadFailed("page", busy).expect(title("Events")).toExist().click(button("Refresh")).expectHas(refresh("events"));
    HtmlScene.start(EventsPage, {}).loadFailed("page", busy).click(button("Retry")).expectHas(refresh("events"));
    HtmlScene.start(AuditPage, {}).loadFailed("page", busy).expect(title("Audit Log")).toExist().click(button("Refresh")).expectHas(refresh("audit"));
    HtmlScene.start(AuditPage, {}).loadFailed("page", busy).click(button("Retry")).expectHas(refresh("audit"));
    HtmlScene.start(SessionsPage, {}).loadFailed("sessions", busy).expect(title("Agent Sessions")).toExist().click(button("Refresh")).expectHas(refresh("sessions"));
    HtmlScene.start(SessionsPage, {}).loadFailed("sessions", busy).click(button("Retry")).expectHas(refresh("sessions"));
  });

  it("say which part of all there is they show", () => {
    HtmlScene.start(SessionsPage, {}).expect(text("The 100 sessions that were used last.")).toExist();
    HtmlScene.start(SessionsPage, { runId: "run_1" }).expect(text("The sessions of the run run_1.")).toExist();
    HtmlScene.start(EventsPage, { type: "run_passed" }).expect(text("Only run_passed.")).toExist();
  });
});

describe("the agent sessions", () => {
  const session = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
    session_id: id, run_id: "run_1", stage_id: "draft-1", protocol: "acp", provider_id: "claude", native_session_id: "", workspace_path: null,
    parent_session_id: null, forked_from_turn: null, status: "active", created_at: "2026-12-21T07:00:00Z", updated_at: "2026-12-21T07:00:00Z", ...over,
  });
  const open = (props: { readonly q?: string; readonly page?: string } = {}) =>
    HtmlScene.start(SessionsPage, { pageSize: "10", ...props }).loaded("sessions", Array.from({ length: 12 }, (_, index) => session(`ses-${index}`, index === 11 ? { run_id: null, protocol: "pi-rpc" } : {})));

  it("shows a page of them at a time", () => {
    open().expect(row("ses-0")).toHaveText(/pending.*run_1 \/ draft-1/).expect(text("1-10 of 12")).toExist().click(button("Next")).expectHas(navigatePush(Sessions({ search: { pageSize: "10", page: "2" } })));
    open({ page: "2" }).expect(text("11-12 of 12")).toExist().expect(text("Page 2 / 2")).toExist().click(button("Prev")).expectHas(navigatePush(Sessions({ search: { pageSize: "10", page: "1" } })));
    open({ page: "2" }).change(choice("50"), "50").expectHas(navigateReplace(Sessions({ search: { pageSize: "50" } })));
    open({ page: "2" }).type(placeholder("Filter sessions by ID, protocol, provider, run..."), "pi").expectHas(navigateReplace(Sessions({ search: { pageSize: "10", q: "pi" } })));
  });

  // An old link, or a list that got shorter, once said "81-12 of 12" and "Page 9 / 2".
  it("shows the last page for a page past the end, and goes back from there", () => {
    open({ page: "9" }).expect(row("ses-11")).toExist().expect(text("11-12 of 12")).toExist().expect(text("Page 2 / 2")).toExist()
      .click(button("Prev")).expectHas(navigatePush(Sessions({ search: { pageSize: "10", page: "1" } })));
    open({ page: "3", q: "zzz" }).expect(text("0-0 of 0")).toExist().expect(text("Page 1 / 1")).toExist();
  });

  it("opens a thread at its step, and offers none for a session without a run", () => {
    open({ q: "PI-RPC" }).expect(row("pi-rpc · claude")).toExist().expect(button("Open Thread")).toBeAbsent();
    open({ q: "ses-3" }).click(button("Open Thread")).expectHas(navigatePush(WorkflowDetail({ params: { runId: "run_1" }, search: { tab: "dag", stage: "draft-1", session: "ses-3" } })));
  });
});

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
