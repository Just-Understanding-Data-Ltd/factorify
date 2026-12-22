/** The pages that list things: what a row says, and that search, order and page live in the address. */
import { describe, it } from "vitest";
import { Command } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { WorkbenchApiError } from "./domain/errors";
import type { AuditRow, BanditsPageData, FactoryEventRow, SessionRow } from "./domain/types";
import { AnnotatePage } from "./pages/annotate-page";
import { BanditsPage } from "./pages/bandits-page";
import { AuditPage, EventsPage, SessionsPage } from "./pages/ops-pages";
import { QueuePage } from "./pages/queue-page";
import { WorkflowsPage } from "./pages/workflows-page";
import { PushCsvCommand, RefreshTagsCommand, UpsertProviderQuotaCommand } from "./queries";
import { navigatePush, navigateReplace, WorkbenchRoute } from "./routes";
import { anyAnswer, button, choice } from "./testing";
import { armRow, factoryRow, runRow } from "./testing/fixtures";

const { inside, tag, text } = Locator;
const { placeholder } = HtmlLocator;
const { Annotate, AnnotateRun, Audit, Bandits, Events, Queue, Sessions, WorkflowDetail, Workflows } = WorkbenchRoute;

const row = (words: string) =>
  Locator.make(`the row of ${words}`, (root) => Locator.all(root, tag("tr")).filter((tr) => Locator.textOf(tr).includes(words)));
const inspect = (runId: string) => navigatePush(WorkflowDetail({ params: { runId }, search: {} }));
const refresh = (scope: "queue" | "workflows") => RefreshTagsCommand.make({ scope }).pipe(Command.asNoop);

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

  it("lists where each run stands, and opens one to annotate or to inspect", () => {
    open().expect(row("Tides")).toHaveText(/run_1.*articles.*draft-1.*81\/100/).expect(text("Showing 2 of 40")).toExist();
    open().click(button("Annotate").pipe(inside(row("Moons")))).expectHas(navigatePush(AnnotateRun({ params: { runId: "run_2" }, search: {} })));
    open().click(button("Workflow").pipe(inside(row("Moons")))).expectHas(inspect("run_2"));
    open().click(button("Refresh")).expectHas(refresh("queue"));
  });

  it("keeps the other filters and the order when one changes, and starts again at the first page", () => {
    open(later).click(button("Passed")).expectHas(navigatePush(Queue({ search: { ...ordered, bucket: "passed" } })));
    open(later).change(choice("clips"), "clips").expectHas(navigatePush(Queue({ search: { ...ordered, factory: "clips" } })));
    const { factory: _, ...anyFactory } = ordered;
    open(later).change(choice("clips"), "").expectHas(navigatePush(Queue({ search: anyFactory })));
    open().change(choice("clips"), "clips").expectHas(navigatePush(Queue({ search: { bucket: "human-approval", factory: "clips" } })));
    open(later).type(placeholder("Filter by Run ID, title, or step..."), " moon ").expectHas(navigateReplace(Queue({ search: { ...ordered, q: "moon" } })));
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
    HtmlScene.start(QueuePage, {}).loaded("factories", factories).loadFailed("runs", new WorkbenchApiError({ status: 500, message: "Busy", path: "/" }))
      .expect(text("Busy")).toExist().click(button("Retry")).expectHas(refresh("queue"));
  });

  it("pushes a batch for a factory", () => {
    open()
      .click(button("Bulk CSV Push"))
      .type(tag("textarea"), "title\nOne")
      .change(choice("clips"), "clips")
      .click(button("Push Batch"))
      .expectHas(PushCsvCommand.make({ queueId: "default", factoryId: "clips", csvText: "title\nOne" }).pipe(anyAnswer));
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
    open(later).type(placeholder("Search Run ID, title, or step..."), " moon ").expectHas(navigateReplace(Workflows({ search: { ...ordered, q: "moon" } })));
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

describe("the table to annotate from", () => {
  const at = { view: "table", factory: "articles", page: "2" };
  const open = (props: { readonly q?: string } = {}) => HtmlScene.start(AnnotatePage, { ...at, ...props }).loaded("runs", runs);

  it("lists each run with its verdict, and opens one in the player or as a workflow", () => {
    open().expect(row("Tides")).toHaveText(/81\/100.*good/).expect(row("Moons")).toHaveText(/clips.*unannotated/);
    open({ q: "GOOD" }).expect(row("Tides")).toExist().expect(row("Moons")).toBeAbsent().expect(text("1 runs")).toExist();
    const player = navigatePush(AnnotateRun({ params: { runId: "run_2" }, search: { ...at, view: "queue" } }));
    open().click(row("Moons")).expectHas(player);
    open().click(button("Annotate").pipe(inside(row("Moons")))).expectHas(player);
  });

  it("starts again at the first page when what it lists changes", () => {
    const first = { view: "table", factory: "articles" };
    open().type(placeholder("Filter annotation queue by title, run ID, factory, verdict..."), "x").expectHas(navigateReplace(Annotate({ search: { ...first, q: "x" } })));
    open().click(button("Factory")).expectHas(navigateReplace(Annotate({ search: { ...first, sort: "factory", dir: "asc" } })));
    open().change(choice("50"), "50").expectHas(navigateReplace(Annotate({ search: { ...first, pageSize: "50" } })));
    open().click(button("Unannotated Only")).expectHas(navigatePush(Annotate({ search: { ...first, unannotatedOnly: "false" } })));
    open().click(button("1-Tap Queue")).expectHas(navigatePush(Annotate({ search: { ...at, view: "queue" } })));
  });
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
  const events = { events: [event("e1", {}), event("e2", { event_type: "worker.online", actor: "studio", run_id: null })], ...more };
  const audits = { items: [audit("a1", {}), audit("a2", { action: "run.create", resource_type: "run", resource_id: "run_1" })], ...more };
  const at = { q: "RUN", cursor: "c1" };

  it("filter by any word of a row, whatever its case, and page by cursor with the search kept", () => {
    const eventsPage = () => HtmlScene.start(EventsPage, at).loaded("page", events);
    eventsPage().expect(text("Showing 1 rows")).toExist().expect(row("studio")).toBeAbsent().click(button("run_1 / draft-1")).expectHas(inspect("run_1"));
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
    HtmlScene.start(EventsPage, { q: "zzz" }).loaded("page", events).expect(text("No records match")).toExist();
    HtmlScene.start(AuditPage, {}).loaded("page", { ...audits, items: [] }).expect(text("No audit records yet")).toExist();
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

  it("opens a thread at its step, and offers none for a session without a run", () => {
    open({ q: "PI-RPC" }).expect(row("pi-rpc · claude")).toExist().expect(button("Open Thread")).toBeAbsent();
    open({ q: "ses-3" }).click(button("Open Thread")).expectHas(navigatePush(WorkflowDetail({ params: { runId: "run_1" }, search: { tab: "dag", stage: "draft-1", session: "ses-3" } })));
  });
});

describe("the arms", () => {
  const data: BanditsPageData = {
    arms: [armRow(), armRow({ id: "arm-2", slug: "warm", role: "explore", reward_sum: 3 })],
    gepa: { enabled: false, howToEnable: null, factories: [] },
    factories,
    providerPacing: { weights: [], config: { enabled: false, reserveFloorPct: 0 } },
    alignment: {},
  };
  const open = (props: { readonly q?: string; readonly page?: string } = {}) => HtmlScene.start(BanditsPage, { factory: "articles", ...props }).loaded("data", data).loaded("providers", []);

  it("show how each does, by any word of the arm", () => {
    open().expect(row("dry")).toHaveText(/baseline.*active.*\(2\.0, 3\.0\).*40\.0% \[0-100%\]/).expect(text("2 arms")).toExist();
    open({ q: "EXPLORE" }).expect(row("dry")).toBeAbsent().expect(row("warm")).toExist().expect(text("2 arms")).toExist();
    open({ page: "2" }).type(placeholder("Filter workflow & model arms by slug, factory, role..."), "x").expectHas(navigateReplace(Bandits({ search: { factory: "articles", q: "x" } })));
    open({ page: "2" }).click(button("Trials")).expectHas(navigateReplace(Bandits({ search: { factory: "articles", sort: "trials", dir: "asc" } })));
  });

  // Saving a percentage once overwrote the reset time and the reserve floor that the server had stored.
  it("save only the weekly percentage of a provider", () => {
    open().click(button("Update Quota")).expectHas(UpsertProviderQuotaCommand.make({ providerId: "claude", weeklyRemainingPct: 75 }).pipe(anyAnswer));
  });
});
