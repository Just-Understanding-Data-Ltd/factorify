import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Collapsible, CollapsibleEvents, Dialog, DialogEvents, ToggleGroup, ToggleGroupEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { beforeEach, describe, it, vi } from "vitest";
import { toast, ToastProvider } from "../../../components/ui/sonner";
import type { WorkflowScheduleRow } from "../../../lib/types";
import { anyAnswer, button, choice } from "../../../testing";
import { armRow, banditsData, busy, factories, factoryRow } from "../../../testing/fixtures";
import { CreateScheduleCommand, UpdateScheduleCommand } from "../queries";
import { NEW_TIMING } from "../timing-choice";
import { ScheduleForm, ScheduleFormEvents } from "./schedule-form";

const { text } = Locator;
const { role } = HtmlLocator;
/** Monday, 6 in the morning. */
const now = Date.parse("2026-12-21T06:00:00.000Z");
const at = "2026-12-21T07:00:00.000Z";
const saved: WorkflowScheduleRow = {
  id: "sch-1", name: "Tides", factory_id: "articles", queue_id: "default", arm_id: "arm-2", cron_expr: "0 7 * * MON-FRI", timezone: "Europe/London", status: "active",
  overlap_policy: "skip", batch_size: 1, priority: "normal", payload_json: '{"topic":"Tides"}', next_run_at: at, last_run_at: at, last_run_id: "run_1", total_runs: 4,
  skipped_runs: 1, buffered_pending: 0, last_error: null, created_at: at, updated_at: at, upcomingRuns: [at],
};
const arms = [armRow(), armRow({ id: "arm-2", slug: "warm" }), armRow({ id: "arm-3", slug: "old", status: "retired" }), armRow({ id: "arm-4", slug: "sharp", factory_id: "clips" })];

/** The runs of this one cannot do without two values. */
const needy = factoryRow("articles", {
  name: "Articles",
  inputFields: [
    { key: "topic", label: "Topic", type: "string", isRequired: true, description: "What it is about" },
    { key: "sources", label: "Sources", type: "json", isRequired: true, example: ["An example"] },
    { key: "audience", label: "Audience", type: "string", isRequired: false },
  ],
  payloadFields: [{ key: "effort", label: "Effort", type: "enum", options: ["low", "high"] }],
});

const open = (schedule: WorkflowScheduleRow | null = null, schedules: ReadonlyArray<WorkflowScheduleRow> = [saved], made = factories) =>
  HtmlScene.start(ScheduleForm, { now, saved: schedule, timing: NEW_TIMING })
    .loaded("schedules", { schedules, presets: [] })
    .loaded("factories", made)
    .loaded("bandits", banditsData(arms))
    .loaded("queues", ["default", "slow"]);
const box = (name: string | RegExp) => role("textbox", { name });
const select = (name: string | RegExp) => role("combobox", { name });
const create = button("Create schedule");
const save = button("Save");
/** What the kit's controls say when somebody presses them, which a scene does not run. */
const pressed = (group: string, ...value: ReadonlyArray<string>) => [ToggleGroup, group, ToggleGroupEvents.Toggled({ value })] as const;
const unfolded = [Collapsible, "More options", CollapsibleEvents.Toggled({ open: true, reason: "trigger-press" })] as const;
const asked = { name: "Articles", factoryId: "articles", cronExpr: "0 7 * * *", timezone: "Europe/London", batchSize: 1, overlapPolicy: "skip", queueId: "default", armId: "auto", payloadJson: "{}" } as const;

describe("the form of a schedule", () => {
  beforeEach(() => {
    vi.stubEnv("TZ", "Europe/London");
  });

  it("needs nothing filled in but what somebody wants otherwise", () => {
    open().expect(box("Name")).toHaveValue("Articles").click(create).expectHas(CreateScheduleCommand.make(asked).pipe(anyAnswer));
    open()
      .change(select("Factory"), "clips")
      .expect(box("Name")).toHaveValue("Clips")
      .type(box("Name"), "Evening clips")
      .type(HtmlLocator.label("Time"), "18:30")
      .click(create)
      .expectHas(CreateScheduleCommand.make({ ...asked, factoryId: "clips", name: "Evening clips", cronExpr: "30 18 * * *" }).pipe(anyAnswer));
  });

  it("can be sent with Enter", () => {
    open().submit(box("Name")).expectHas(CreateScheduleCommand.make(asked).pipe(anyAnswer));
  });

  it("shows the next three times while the times are chosen", () => {
    const form = open();
    for (const next of ["Today at 07:00", "Tomorrow at 07:00", "Wednesday at 07:00"]) form.expect(text(next)).toExist();
    const weekly = open().childEmit(...pressed("When", "weekly")).childEmit(...pressed("Days", "1", "5"));
    for (const next of ["Today at 07:00", "Friday at 07:00", "Mon 28 December at 07:00"]) weekly.expect(text(next)).toExist();
    weekly.click(create).expectHas(CreateScheduleCommand.make({ ...asked, cronExpr: "0 7 * * 1,5" }).pipe(anyAnswer));
    open().childEmit(...pressed("When", "monthly")).change(select("Day of the month"), "31").expect(text("Left out in a month that has none")).toExist();
    open().childEmit(...pressed("When", "hourly")).type(box("Minutes past the hour"), "15").click(create).expectHas(CreateScheduleCommand.make({ ...asked, cronExpr: "15 * * * *" }).pipe(anyAnswer));
  });

  it("says what is missing, and cannot be sent until it is there", () => {
    const noDay = open().childEmit(...pressed("When", "weekly")).childEmit(...pressed("Days"));
    noDay.expect(create).toBeDisabled().childEmit(...pressed("Days", "0")).expect(create).toBeDisabled(false);
    const custom = open().childEmit(...pressed("When", "custom")).type(box("Cron expression"), "61 * * * *");
    custom.expect(create).toBeDisabled();
    custom.type(box(/^Cron expression/), "0 9 * * 1-5").expect(text("Every weekday at 09:00", { exact: true })).toExist().expect(create).toBeDisabled(false);
  });

  it("has the rest folded away, with what is set in it", () => {
    open().expect(text("1 run each time, none while the last one is still going")).toExist().expect(box("Runs each time")).toBeAbsent();
    open()
      .childEmit(...unfolded)
      .type(box("Runs each time"), "3")
      .change(select("If the last run is still going"), "buffer_one")
      .change(select("Queue"), "slow")
      .change(select("Arm"), "arm-2")
      .type(box("Topic"), "Tides")
      .change(choice("high"), "high")
      .click(create)
      .expectHas(
        CreateScheduleCommand.make({ ...asked, batchSize: 3, overlapPolicy: "buffer_one", queueId: "slow", armId: "arm-2", payloadJson: '{\n  "topic": "Tides",\n  "effort": "high"\n}' }).pipe(anyAnswer),
      );
  });

  it("says once what has to be put right: at its field, and below while that is folded away", () => {
    const below = text("Runs each time: give a whole number from 1 to 50");
    const tooMany = open().childEmit(...unfolded).type(box("Runs each time"), "70");
    tooMany.expect(create).toBeDisabled().expect(text("Give a whole number from 1 to 50")).toExist().expect(below).toBeAbsent();
    tooMany.childEmit(Collapsible, "More options", CollapsibleEvents.Toggled({ open: false, reason: "trigger-press" })).expect(below).toExist();
    const lost = { ...saved, timezone: "Mars/Base" };
    open(lost, [lost]).expect(text('There is no time zone "Mars/Base"', { exact: true })).toHaveCount(1).expect(save).toBeDisabled();
  });

  it("asks for what the runs of its factory cannot do without beside the factory, and for the rest where it is folded away", () => {
    const lacks = (what: string) => text(what, { exact: true });
    const form = open(null, [], [needy, ...factories]).expect(create).toBeDisabled().expect(lacks("Fill in Topic and Sources")).toExist().expect(text("What it is about")).toExist().expect(text('As JSON, for example ["An example"]')).toExist();
    form.expect(box("Audience")).toBeAbsent().type(box("Topic"), "Tides").expect(lacks("Fill in Sources")).toExist();
    form.type(box("Sources"), '["Tide tables"').expect(create).toBeDisabled().expect(text("This is not valid JSON")).toHaveCount(1).expect(text("Fill in")).toBeAbsent();
    form.type(box(/^Sources/), '["Tide tables"]').expect(text("1 run each time, none while the last one is still going", { exact: true })).toExist();
    form.childEmit(...unfolded).expect(box("Topic")).toHaveCount(1).type(box("Audience"), "Sailors").click(create)
      .expectHas(CreateScheduleCommand.make({ ...asked, payloadJson: JSON.stringify({ topic: "Tides", sources: ["Tide tables"], audience: "Sailors" }, null, 2) }).pipe(anyAnswer));
  });

  it("asks for them again as soon as the JSON lacks them, and leaves a JSON with a mistake alone", () => {
    const json = box(/^Start values, as JSON/);
    const form = open(null, [], [needy]).type(box("Topic"), "Tides").childEmit(...unfolded).childEmit(...pressed("Fields or JSON", "json"));
    form.type(json, '{"topic": "Moons", "sources": []}').expect(box("Topic")).toHaveValue("Moons").expect(create).toBeDisabled(false);
    form.type(json, "{").expect(box("Topic")).toBeDisabled().expect(box("Sources")).toBeDisabled().expect(create).toBeDisabled();
    form.type(json, "{}").expect(box("Topic")).toBeDisabled(false).expect(text("Fill in Topic and Sources")).toExist();
  });

  it("shows a text of several lines with all of them", () => {
    const lines = { ...saved, payload_json: JSON.stringify({ topic: "Tides\nand moons" }) };
    open(lines, [lines], [needy]).expect(Locator.and(Locator.tag("textarea"), box("Topic"))).toHaveValue("Tides\nand moons");
  });

  it("offers the arms of its factory, but for those that were retired", () => {
    const form = open().childEmit(...unfolded);
    for (const [arm, there] of [["auto", true], ["arm-1", true], ["arm-3", false], ["arm-4", false]] as const) {
      const option = Locator.inside(select("Arm"), Locator.attr("value", arm));
      if (there) form.expect(option).toExist();
      else form.expect(option).toBeAbsent();
    }
  });

  it("shows the start values as fields or as JSON, and loses nothing on the way", () => {
    const form = open().childEmit(...unfolded).type(box("Topic"), "Tides").childEmit(...pressed("Fields or JSON", "json"));
    form.expect(box("Start values, as JSON")).toHaveValue('{\n  "topic": "Tides"\n}');
    form
      .type(box("Start values, as JSON"), '{"topic": "Moons", "audience": "sailors"}')
      .childEmit(...pressed("Fields or JSON", "fields"))
      .expect(box("Topic")).toHaveValue("Moons")
      .expect(text("Also sent: audience. To change that, look at the JSON.")).toExist();
    form.childEmit(...pressed("Fields or JSON", "json")).type(box("Start values, as JSON"), "{").expect(create).toBeDisabled().childEmit(...pressed("Fields or JSON", "fields")).expect(box(/^Start values, as JSON/)).toHaveValue("{");
  });

  it("names a schedule as none is named yet, and says when two have one name", () => {
    const form = open(null, [{ ...saved, name: "Articles" }]);
    form.expect(box("Name")).toHaveValue("Articles 2");
    form.type(box("Name"), "articles").expect(text("Another schedule has this name too")).toExist();
  });

  it("says when a new one runs first", () => {
    open()
      .click(create)
      .resolve(CreateScheduleCommand, { ok: true, schedule: { ...saved, name: "Articles" } })
      .sent(ToastProvider, toast.success({ id: "schedule-saved", title: 'Created "Articles"', description: "It runs next in 1 hour, today at 07:00." }))
      .emitted(ScheduleFormEvents.Closed());
  });

  it("stays open with what was typed when the control plane refuses, and says why until something is changed", () => {
    const refused = open().type(box("Name"), "Evening").click(create).fail(CreateScheduleCommand, busy);
    refused.expect(role("alert")).toHaveText("It was not saved. Busy").expect(box("Name")).toHaveValue("Evening").expect(create).toBeDisabled(false);
    refused.click(create).expect(role("alert")).toBeAbsent().fail(CreateScheduleCommand, busy).expect(role("alert")).toExist();
    refused.type(box("Name"), "Evenings").expect(role("alert")).toBeAbsent();
  });

  it("stays until there is an answer, so that nobody takes for saved what was not", () => {
    open(saved).type(box("Name"), "Tide").click(save).keepPending(UpdateScheduleCommand).expect(button("Saving...")).toHaveAttribute("aria-disabled", "true").expect(button("Cancel")).toBeDisabled()
      .childEmit(Dialog, DialogEvents.RequestedClose({ reason: "escape-key" }))
      .fail(UpdateScheduleCommand, busy).expect(role("alert")).toHaveText("It was not saved. Busy")
      .click(button("Cancel")).emitted(ScheduleFormEvents.Closed());
  });

  it("shows what is saved, and sends only what was changed", () => {
    const form = () => open(saved);
    form().expect(box("Name")).toHaveValue("Tides").expect(HtmlLocator.label("Time")).toHaveValue("07:00").expect(button("Weekdays")).toHaveAttribute("aria-pressed", "true");
    form().type(box("Name"), "Moons").click(save).expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-1", name: "Moons" }).pipe(anyAnswer))
      .resolve(UpdateScheduleCommand, { ok: true, schedule: { ...saved, name: "Moons", status: "paused" } })
      .sent(ToastProvider, toast.success({ id: "schedule-saved", title: 'Saved "Moons"', description: "It is off, so it starts nothing." }))
      .emitted(ScheduleFormEvents.Closed());
    form().click(save).emitted(ScheduleFormEvents.Closed());
    // The arm is one of the factory that it was for.
    form().change(select("Factory"), "clips").click(save).expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-1", factoryId: "clips", armId: "auto" }).pipe(anyAnswer));
  });

  it("leaves an expression that no simple choice can say as it is", () => {
    const odd = { ...saved, cron_expr: "*/7 3-5 1,15 * *" };
    open(odd, [odd]).expect(box("Cron expression")).toHaveValue("*/7 3-5 1,15 * *").type(box("Name"), "Moons").click(save)
      .expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-1", name: "Moons" }).pipe(anyAnswer));
  });

  it("shows what it was given that is not there any more", () => {
    const orphan = { ...saved, factory_id: "letters", queue_id: "closed", arm_id: "arm-9", timezone: "Mars/Base" };
    const form = open(orphan, [orphan]).expect(select("Factory")).toHaveValue("letters").expect(text("letters (gone)")).toExist().expect(text('There is no time zone "Mars/Base"')).toExist();
    form.childEmit(...unfolded).expect(select("Queue")).toHaveValue("closed").expect(select("Arm")).toHaveValue("arm-9");
  });

  it("opens at the start values when those are what has to be put right, and says why", () => {
    const misfit = { ...saved, obstacle: { kind: "values", message: 'What it starts its runs with does not fit what "articles" takes' } } as const;
    open(misfit, [misfit]).expect(text('What it starts its runs with does not fit what "articles" takes. It starts nothing until that is put right.')).toExist().expect(box("Topic")).toHaveValue("Tides");
    open(saved).expect(text("until that is put right")).toBeAbsent().expect(box("Topic")).toBeAbsent();
    // What is missing is asked for beside the factory, so the rest stays folded away.
    const form = open(misfit, [misfit], [needy]).expect(text('Its runs need a value for "Sources". It starts nothing until that is put right.')).toExist().expect(box("Runs each time")).toBeAbsent();
    form.type(box("Sources"), "[]").expect(box("Runs each time")).toBeAbsent().click(save)
      .expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-1", payloadJson: JSON.stringify({ topic: "Tides", sources: [] }, null, 2) }).pipe(anyAnswer));
    // As it is, it can still get another name.
    open(misfit, [misfit], [needy]).type(box("Name"), "Moons").click(save).expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-1", name: "Moons" }).pipe(anyAnswer));
  });

  it("says when somebody else has changed the schedule since, and overwrites only what was changed here", () => {
    const changed = text("This schedule was changed while the form was open");
    open(saved, [{ ...saved, skipped_runs: 2, updated_at: "2026-12-21T07:01:00.000Z" }]).expect(changed).toBeAbsent();
    open(saved, [{ ...saved, cron_expr: "0 9 * * *" }]).expect(changed).toExist().type(box("Name"), "Moons").click(save)
      .expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-1", name: "Moons" }).pipe(anyAnswer));
  });

  it("makes a schedule anew that was deleted meanwhile", () => {
    const off = { ...saved, status: "paused" } as const;
    open(off, [])
      .expect(text("This schedule was deleted while the form was open. You can create it again from what is here.")).toExist()
      .click(button("Create it again"))
      .expectHas(CreateScheduleCommand.make({ ...asked, name: "Tides", cronExpr: "0 7 * * MON-FRI", armId: "arm-2", payloadJson: '{"topic":"Tides"}', status: "paused", priority: "normal" }).pipe(anyAnswer));
  });

  // One that was opened before the factories had loaded once named the example factory.
  it("waits for the factories, and says when there are none", () => {
    const start = () => HtmlScene.start(ScheduleForm, { now, saved: null, timing: NEW_TIMING }).loaded("schedules", { schedules: [], presets: [] }).loaded("bandits", banditsData([])).loaded("queues", []);
    start().keepPending("factories").expect(create).toBeDisabled().loaded("factories", factories).expect(select("Factory")).toHaveValue("articles").expect(create).toBeDisabled(false);
    start().loaded("factories", []).expect(text("There is no factory to run yet")).toExist().expect(create).toBeDisabled();
    open().loadFailed("factories", busy).click(create).expectHas(CreateScheduleCommand.make(asked).pipe(anyAnswer));
  });
});
