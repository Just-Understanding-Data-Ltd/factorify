import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { refresh } from "../../lib/queries";
import { navigatePush, navigateReplace, WorkbenchRoute } from "../../lib/routes";
import type { AuditRow, FactoryEventRow, SessionRow } from "../../lib/types";
import { button, choice, link, row } from "../../testing";
import { busy } from "../../testing/fixtures";
import { AuditPage, EventsPage, SessionsPage } from "./ops-pages";

const { tag, text } = Locator;
const { placeholder } = HtmlLocator;
const { Audit, Events, Sessions, WorkflowDetail } = WorkbenchRoute;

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
  const next = { ...at, cursor: "c2" };

  it("filter by any word of a row, whatever its case, and page by cursor with the search kept", () => {
    const eventsPage = () => HtmlScene.start(EventsPage, at).loaded("page", events);
    eventsPage().expect(text("1 event on this page, and there are more pages")).toExist().expect(row("studio")).toBeAbsent().expect(link("run_1")).toHaveAttribute("href", "/workflows/run_1");
    eventsPage().type(placeholder("Filter by event type, actor, run..."), "x").expectHas(navigateReplace(Events({ search: { ...at, q: "x" } })));
    eventsPage().click(button("By")).expectHas(navigateReplace(Events({ search: { ...at, sort: "actor", dir: "asc" } })));
    eventsPage()
      .click(button("Next")).keepPending(navigatePush(Events({ search: next }))).props(next).loaded("page", events)
      .click(button("Previous")).expectHas(navigatePush(Events({ search: at })));

    const auditPage = () => HtmlScene.start(AuditPage, at).loaded("page", audits);
    auditPage().expect(row("run.create")).toHaveText(/operator.*run:run_1.*Dec 21/).expect(row("queue.pause")).toBeAbsent();
    auditPage().type(placeholder("Filter audit records by action, actor, resource..."), "").expectHas(navigateReplace(Audit({ search: { cursor: "c1" } })));
    auditPage().click(button("Of what")).expectHas(navigateReplace(Audit({ search: { ...at, sort: "resource", dir: "asc" } })));
    auditPage()
      .click(button("Next")).keepPending(navigatePush(Audit({ search: next }))).props(next).loaded("page", audits)
      .click(button("Previous")).expectHas(navigatePush(Audit({ search: at })));
  });

  it("say so when nothing matches or nothing is there", () => {
    const { nextCursor, hasMore } = { nextCursor: null, hasMore: false };
    // Only the page that is open is searched, so the others may still have it.
    HtmlScene.start(EventsPage, { q: "zzz" }).loaded("page", events).expect(text("Nothing on this page matches")).toExist();
    HtmlScene.start(EventsPage, { q: "zzz" }).loaded("page", { ...events, nextCursor, hasMore }).expect(text("No records match")).toExist().expect(text("0 events on this page")).toExist().expect(text("there are more pages")).toBeAbsent();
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
    open().expect(row("ses-0")).toHaveText(/claude.*acp.*active.*run_1.*draft-1/).expect(text("1-10 of 12")).toExist().click(button("Next")).expectHas(navigatePush(Sessions({ search: { pageSize: "10", page: "2" } })));
    open({ page: "2" }).expect(text("11-12 of 12")).toExist().expect(text("Page 2 of 2")).toExist().click(button("Previous")).expectHas(navigatePush(Sessions({ search: { pageSize: "10", page: "1" } })));
    open({ page: "2" }).change(choice("50"), "50").expectHas(navigateReplace(Sessions({ search: { pageSize: "50" } })));
    open({ page: "2" }).type(placeholder("Filter sessions by ID, protocol, provider, run..."), "pi").expectHas(navigateReplace(Sessions({ search: { pageSize: "10", q: "pi" } })));
  });

  // An old link, or a list that got shorter, once said "81-12 of 12" and "Page 9 of 2".
  it("shows the last page for a page past the end, and goes back from there", () => {
    open({ page: "9" }).expect(row("ses-11")).toExist().expect(text("11-12 of 12")).toExist().expect(text("Page 2 of 2")).toExist()
      .click(button("Previous")).expectHas(navigatePush(Sessions({ search: { pageSize: "10", page: "1" } })));
    open({ page: "3", q: "zzz" }).expect(text("0 sessions")).toExist().expect(button("Previous")).toBeAbsent();
  });

  it("opens a thread at its step, and offers none for a session without a run", () => {
    open({ q: "PI-RPC" }).expect(row("pi-rpc")).toExist().expect(button("Open thread")).toBeAbsent();
    open({ q: "ses-3" }).click(button("Open thread")).expectHas(navigatePush(WorkflowDetail({ params: { runId: "run_1" }, search: { stage: "draft-1", session: "ses-3" } })));
  });
});
