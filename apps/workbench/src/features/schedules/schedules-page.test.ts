import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Dialog, DialogEvents, Menu, MenuEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { beforeEach, describe, it, vi } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { refresh } from "../../lib/queries";
import type { WorkflowScheduleRow } from "../../lib/types";
import { anyAnswer, button } from "../../testing";
import { busy, factories } from "../../testing/fixtures";
import { ScheduleForm, ScheduleFormEvents } from "./components/schedule-form";
import { DeleteScheduleCommand, TriggerScheduleCommand, UpdateScheduleCommand } from "./queries";
import { SchedulesMessage, SchedulesPage } from "./schedules-page";

const { text } = Locator;
const { role } = HtmlLocator;
/** Monday, 6 in the morning. */
const now = Date.parse("2026-12-21T06:00:00.000Z");
const at = "2026-12-21T07:00:00.000Z";
const run = (id: string, status: string) => ({ id, status, created_at: "2026-12-21T04:00:00.000Z", updated_at: at });
const tides: WorkflowScheduleRow = {
  id: "sch-1", name: "Tides", factory_id: "articles", queue_id: "default", arm_id: "auto", cron_expr: "0 7 * * 1-5", timezone: "Europe/London", status: "active",
  overlap_policy: "skip", batch_size: 1, priority: "normal", payload_json: "{}", next_run_at: at, last_run_at: "2026-12-21T04:00:00.000Z", last_run_id: "run_1", total_runs: 4,
  skipped_runs: 0, buffered_pending: 0, last_error: null, created_at: at, updated_at: at, upcomingRuns: [at], lastRuns: [run("run_1", "passed")], openRuns: { count: 0, oldest: null }, obstacle: null,
};
const moons: WorkflowScheduleRow = {
  ...tides, id: "sch-2", name: "Moons", status: "paused", cron_expr: "*/7 3-5 * * *", timezone: "Asia/Tokyo", batch_size: 3, last_run_at: null, last_run_id: null, total_runs: 0, upcomingRuns: [], lastRuns: [],
};

const open = (...schedules: ReadonlyArray<WorkflowScheduleRow>) =>
  HtmlScene.start(SchedulesPage, {}).loaded("schedules", { schedules, presets: [] }).loaded("factories", factories).subscription("schedules/clock", SchedulesMessage.Ticked({ now }));
/** What the menu of a schedule says when somebody picks from it, which a scene does not run. */
const picked = (id: string, action: string) => [Menu, `actions-${id}`, MenuEvents.Picked({ value: action })] as const;
const onOff = (name: string) => role("switch", { name });

describe("the schedules", () => {
  beforeEach(() => {
    vi.stubEnv("TZ", "Europe/London");
  });

  it("say what they start, when, when next and how it went last", () => {
    const page = open(tides, moons);
    for (const said of ["Tides", "Every weekday at 07:00, London time", "Articles", "Next run in 1 hour", "Today at 07:00", "Last run passed", "2 hours ago"]) page.expect(Locator.inside(Locator.tag("li"), text(said, { exact: true }))).toExist();
    // One that is off says so, and one that has no short sentence says its expression.
    for (const said of ["Moons", "*/7 3-5 * * *", ", Tokyo time, 3 runs each time", "Off", "Not run yet"]) page.expect(text(said)).toExist();
    page.expect(role("link", { name: "Last run passed" })).toHaveAttribute("href", "/workflows/run_1");
  });

  it("say what stands in the way of one, and lead to what can be done about it", () => {
    const stuck = { ...tides, skipped_runs: 12, openRuns: { count: 1, oldest: run("run_7", "sleeping") }, obstacle: { kind: "skipping", message: "Its last run has not ended" } } as const;
    open(stuck).expect(text("Its last run has not ended. 12 times so far.")).toExist().expect(role("link", { name: "Open that run, from 2 hours ago" })).toHaveAttribute("href", "/workflows/run_7");
    open({ ...tides, obstacle: { kind: "missed", message: "Factorify was not running" } }).expect(text("Factorify was not running.")).toExist().expect(role("link", { name: /^Open that run/ })).toBeAbsent();
    open({ ...tides, factory_id: "gone", obstacle: { kind: "factory", message: 'Factory "gone" does not exist' } })
      .expect(text("gone", { exact: true })).toExist()
      .click(button("Choose another factory")).childEmit(ScheduleForm, "schedule form", ScheduleFormEvents.Closed());
    open({ ...tides, obstacle: { kind: "values", message: "What it starts its runs with does not fit" } }).expect(text("What it starts its runs with does not fit.")).toExist().expect(text("No next run")).toExist()
      .click(button("Change the start values")).childEmit(ScheduleForm, "schedule form", ScheduleFormEvents.Closed());
    open({ ...tides, timezone: "Mars/Base", obstacle: { kind: "timing", message: 'There is no time zone "Mars/Base"' } }).expect(text("No next run")).toExist().click(button("Choose other times"))
      .childEmit(ScheduleForm, "schedule form", ScheduleFormEvents.Closed());
  });

  it("are turned on and off, one at a time", () => {
    const page = open(tides, moons);
    page.expect(onOff("Tides")).toBeChecked().expect(onOff("Moons")).toBeChecked(false);
    page.click(onOff("Tides")).expect(onOff("Tides")).toBeDisabled().expect(onOff("Moons")).toBeDisabled(false)
      .expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-1", status: "paused" }).pipe(anyAnswer))
      .fail(UpdateScheduleCommand, busy)
      .sent(ToastProvider, toast.error({ id: "schedule-error", title: "That did not work", description: "Busy" }))
      .expect(onOff("Tides")).toBeDisabled(false);
    open(moons).click(onOff("Moons")).expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-2", status: "active" }).pipe(anyAnswer));
  });

  it("are run now, which warns when it started nothing", () => {
    const answer = { ok: true, scheduleId: "sch-1", scheduleName: "Tides", factoryId: "articles", queueId: "default", nextRunAt: at } as const;
    const started = () => open(tides).childEmit(...picked("sch-1", "run")).expectHas(TriggerScheduleCommand.make({ scheduleId: "sch-1" }).pipe(anyAnswer));
    started().resolve(TriggerScheduleCommand, { ...answer, outcome: "triggered", createdRunIds: ["run_2"] })
      .sent(ToastProvider, toast.success({ id: "schedule-done", title: '"Tides" started 1 run' }));
    started().resolve(TriggerScheduleCommand, { ...answer, outcome: "skipped", createdRunIds: [] })
      .sent(ToastProvider, toast.warning({ id: "schedule-done", title: '"Tides" started nothing: its last run is still going' }));
  });

  it("are deleted only once somebody has said so, knowing what stays", () => {
    const asked = open(tides, moons).childEmit(...picked("sch-1", "delete"));
    asked.expect(text('Delete "Tides"?')).toExist().expect(text("It starts no more runs. The 4 runs that it has started stay.")).toExist().expectNone();
    asked.childEmit(Dialog, DialogEvents.RequestedClose({ reason: "escape-key" })).expect(text('Delete "Tides"?')).toBeAbsent().expectNone();
    open({ ...tides, total_runs: 1 }).childEmit(...picked("sch-1", "delete")).expect(text("It starts no more runs. The run that it has started stays.")).toExist();
    open(tides, moons).childEmit(...picked("sch-2", "delete")).expect(text("It has not started a run yet.")).toExist()
      .click(button("Delete"))
      .expectHas(DeleteScheduleCommand.make({ scheduleId: "sch-2" }).pipe(anyAnswer))
      .resolve(DeleteScheduleCommand, { ok: true, deleted: true, scheduleId: "sch-2" })
      .sent(ToastProvider, toast.success({ id: "schedule-done", title: 'Deleted "Moons"' }))
      .expect(text('Delete "Moons"?')).toBeAbsent();
  });

  it("say in the question why one was not deleted, until somebody tries again", () => {
    open(tides).childEmit(...picked("sch-1", "delete")).click(button("Delete")).expect(button("Delete")).toHaveAttribute("aria-disabled", "true")
      .fail(DeleteScheduleCommand, busy).expect(role("alert")).toHaveText("It was not deleted. Busy").expectNone()
      .click(button("Delete")).expect(role("alert")).toBeAbsent()
      .resolve(DeleteScheduleCommand, { ok: true, deleted: true, scheduleId: "sch-1" }).expect(text('Delete "Tides"?')).toBeAbsent();
    // Beside the list, when the question was closed by then.
    open(tides).childEmit(...picked("sch-1", "delete")).click(button("Delete")).keepPending(DeleteScheduleCommand).childEmit(Dialog, DialogEvents.RequestedClose({ reason: "escape-key" }))
      .fail(DeleteScheduleCommand, busy).sent(ToastProvider, toast.error({ id: "schedule-error", title: "That did not work", description: "Busy" }));
  });

  it("have one form to make and to change them, and examples to start from while there is none", () => {
    const form = (page: ReturnType<typeof open>) => page.childEmit(ScheduleForm, "schedule form", ScheduleFormEvents.Closed());
    form(open(tides).click(button("New schedule")));
    form(open(tides).childEmit(...picked("sch-1", "edit")));
    form(open().expect(text("No schedules yet")).toExist().click(button(/^Every weekday morning/)));
  });

  it("are read again together with the factories they are for", () => {
    HtmlScene.start(SchedulesPage, {}).loadFailed("schedules", busy).loaded("factories", factories).expect(text("The schedules could not be loaded")).toExist().click(button("Retry")).expectHas(refresh("all"));
  });
});
