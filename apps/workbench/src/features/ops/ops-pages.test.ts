import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { refresh } from "../../lib/queries";
import { navigatePush, navigateReplace, openConversation, openRun, WorkbenchRoute } from "../../lib/routes";
import type { AuditRow, FactoryEventRow, ListedSessionRow } from "../../lib/types";
import { button, choice, click, link, row } from "../../testing";
import { busy } from "../../testing/fixtures";
import { AuditPage, EventsPage, SessionsPage } from "./ops-pages";

const { attr, inside, tag, text } = Locator;
const { placeholder, role } = HtmlLocator;
const { Audit, Events, Sessions } = WorkbenchRoute;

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
    eventsPage().type(placeholder("Search by event, run or who did it"), "x").expectHas(navigateReplace(Events({ search: { ...at, q: "x" } })));
    eventsPage().click(button("By")).expectHas(navigateReplace(Events({ search: { ...at, sort: "actor", dir: "asc" } })));
    eventsPage()
      .click(button("Next")).keepPending(navigatePush(Events({ search: next }))).props(next).loaded("page", events)
      .click(button("Previous")).expectHas(navigatePush(Events({ search: at })));

    const auditPage = () => HtmlScene.start(AuditPage, at).loaded("page", audits);
    auditPage().expect(row("run.create")).toHaveText(/operator.*run:run_1.*Dec 21/).expect(row("queue.pause")).toBeAbsent();
    auditPage().type(placeholder("Search by action, id or who did it"), "").expectHas(navigateReplace(Audit({ search: { cursor: "c1" } })));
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
    HtmlScene.start(EventsPage, {}).loadFailed("page", busy).click(button("Try again")).expectHas(refresh("events"));
    HtmlScene.start(AuditPage, {}).loadFailed("page", busy).expect(title("Audit log")).toExist().click(button("Refresh")).expectHas(refresh("audit"));
    HtmlScene.start(AuditPage, {}).loadFailed("page", busy).click(button("Try again")).expectHas(refresh("audit"));
    HtmlScene.start(SessionsPage, {}).loadFailed("sessions", busy).expect(title("Agent sessions")).toExist().click(button("Refresh")).expectHas(refresh("sessions"));
    HtmlScene.start(SessionsPage, {}).loadFailed("sessions", busy).click(button("Try again")).expectHas(refresh("sessions"));
  });

  it("say which part of all there is they show", () => {
    HtmlScene.start(SessionsPage, {}).expect(text("The 100 sessions that were used last.")).toExist();
    HtmlScene.start(SessionsPage, { runId: "run_1" }).expect(text("The sessions of the run run_1.")).toExist();
    HtmlScene.start(EventsPage, { type: "run_passed" }).expect(text("Only run_passed.")).toExist();
  });
});

describe("the agent sessions", () => {
  const session = (id: string, over: Partial<ListedSessionRow> = {}): ListedSessionRow => ({
    session_id: id, run_id: "run_1", stage_id: "draft-1", protocol: "claude-agent-rpc", provider_id: "claude", native_session_id: "", workspace_path: null,
    parent_session_id: null, forked_from_turn: null, status: "completed", created_at: "2026-12-21T07:00:00Z", updated_at: "2026-12-21T07:00:00Z",
    run_title: "How tides work", run_status: "passed", worked_ms: 187_000, working_since: null, used_tokens: 50_000, max_tokens: 200_000, ...over,
  });
  /** The page at eight, with these sessions. */
  const listing = (...sessions: ReadonlyArray<ListedSessionRow>) =>
    HtmlScene.start(SessionsPage, {}).loaded("sessions", sessions).subscription("workbench/SessionsClock", { _tag: "Ticked", now: Date.parse("2026-12-21T08:00:00Z") });
  const place = { runId: "run_1", stageId: "draft-1", sessionId: "ses-1" };

  it("say which step asked which agent, for which run, how that stands, how long it took and how much the agent has in mind", () => {
    listing(session("ses-1"))
      .expect(row("draft-1")).toHaveText(/^draft-1\s*Claude Code\s*How tides work\s*Done\s*3m 7s.*25%\s*1 hour ago$/)
      .expect(attr("data-provider-logo", "claude")).toExist();
    listing(session("ses-1", { parent_session_id: "ses-0", forked_from_turn: 1, provider_id: "claude-work" })).expect(row("draft-1")).toHaveText(/^draft-1 Copy\s*Claude Code, claude-work/);
  });

  it("say that an agent works only while its run does, and how long so far", () => {
    const cutShort = { status: "active", worked_ms: 60_000, working_since: "2026-12-21T07:58:00Z" };
    listing(session("ses-1", { ...cutShort, run_status: "running" })).expect(row("draft-1")).toHaveText(/Working\s*3m 0s so far/);
    // Its worker went away in the middle of an answer, which nobody ended since.
    listing(session("ses-1", { ...cutShort, run_status: "failed" })).expect(row("draft-1")).toHaveText(/Stopped\s*1m 0s/).expect(text("so far")).toBeAbsent();
  });

  it("say nothing of what nobody knows", () => {
    const unknown = { run_title: null, run_status: null, worked_ms: null, used_tokens: null, max_tokens: null };
    listing(session("ses-1", unknown)).expect(row("draft-1")).toHaveText(/^draft-1\s*Claude Code\s*run_1\s*Done\s*1 hour ago$/);
    listing(session("ses-1", { ...unknown, run_id: null, stage_id: null })).expect(row("Claude Code")).toHaveText(/^Claude Code\s*Done\s*1 hour ago$/);
  });

  it("open from anywhere in their row, and are links that the browser can open elsewhere", () => {
    listing(session("ses-1")).expect(link("draft-1")).toHaveAttribute("href", "/workflows/run_1?stage=draft-1&session=ses-1").click(link("draft-1")).expectExact(openConversation(place));
    listing(session("ses-1")).click(row("draft-1")).expectExact(openConversation(place));
    listing(session("ses-1")).fire(link("draft-1"), "click", click({ meta: true })).expectIgnored();
    listing(session("ses-1")).expect(link("How tides work")).toHaveAttribute("href", "/workflows/run_1").click(link("How tides work")).expectExact(openRun("run_1"));
    // One without a run has no page that could show it.
    listing(session("ses-1", { run_id: null })).expect(role("link")).toBeAbsent().click(row("draft-1")).expectNone();
  });

  const open = (props: { readonly q?: string; readonly page?: string; readonly sort?: string; readonly dir?: string } = {}) =>
    HtmlScene.start(SessionsPage, { pageSize: "10", ...props }).loaded(
      "sessions",
      Array.from({ length: 12 }, (_, index) => session(`ses-${index}`, { stage_id: `step-${index}`, updated_at: `2026-12-21T07:00:${59 - index}Z`, ...(index === 11 ? { protocol: "pi-rpc", status: "failed" } : {}) })),
    );

  it("show a page of them at a time, the last used first", () => {
    open().expect(row("step-0")).toExist().expect(row("step-10")).toBeAbsent().expect(text("1-10 of 12")).toExist().click(button("Next")).expectHas(navigatePush(Sessions({ search: { pageSize: "10", page: "2" } })));
    open({ page: "2" }).expect(text("11-12 of 12")).toExist().expect(text("Page 2 of 2")).toExist().click(button("Previous")).expectHas(navigatePush(Sessions({ search: { pageSize: "10", page: "1" } })));
    open({ page: "2" }).change(choice("50"), "50").expectHas(navigateReplace(Sessions({ search: { pageSize: "50" } })));
  });

  it("are found by step, run, agent or how they stand, and put in order by each", () => {
    open({ page: "2" }).type(placeholder("Search by step, run or agent"), "pi").expectHas(navigateReplace(Sessions({ search: { pageSize: "10", q: "pi" } })));
    for (const q of ["PI-RPC", "failed", "STEP-11", "ses-11"]) open({ q }).expect(inside(tag("tbody"), tag("tr"))).toHaveCount(1).expect(row("step-11")).toExist();
    open({ q: "tides" }).expect(text("1-10 of 12")).toExist();
    open({ sort: "state", dir: "desc" }).expect(tag("tbody")).toHaveText(/^step-11/);
    open().click(button("Time taken")).expectHas(navigateReplace(Sessions({ search: { pageSize: "10", sort: "took", dir: "asc" } })));
  });

  // An old link, or a list that got shorter, once said "81-12 of 12" and "Page 9 of 2".
  it("show the last page for a page past the end, and go back from there", () => {
    open({ page: "9" }).expect(row("step-11")).toExist().expect(text("11-12 of 12")).toExist().expect(text("Page 2 of 2")).toExist()
      .click(button("Previous")).expectHas(navigatePush(Sessions({ search: { pageSize: "10", page: "1" } })));
    open({ page: "3", q: "zzz" }).expect(text("0 sessions")).toExist().expect(button("Previous")).toBeAbsent();
  });

  it("say when there are none yet, and what makes one", () => {
    listing().expect(text("No agent has worked yet")).toExist().expect(text("A session begins when a step of a run asks an agent.")).toExist();
  });
});
