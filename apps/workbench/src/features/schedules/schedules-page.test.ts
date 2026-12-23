import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { navigatePush, WorkbenchRoute } from "../../lib/routes";
import type { WorkflowScheduleRow } from "../../lib/types";
import { anyAnswer, button, choice } from "../../testing";
import { armRow, banditsData, busy, factories } from "../../testing/fixtures";
import { CreateBanditArmCommand } from "../bandits/queries";
import { CreateScheduleCommand, DeleteScheduleCommand, TriggerScheduleCommand, UpdateScheduleCommand } from "./queries";
import { SchedulesPage } from "./schedules-page";

const { text } = Locator;
const { placeholder, role } = HtmlLocator;
const at = "2026-12-21T07:00:00Z";
const bandits = banditsData([armRow(), armRow({ id: "arm-2", slug: "warm" })]);

describe("the schedules", () => {
  const schedule: WorkflowScheduleRow = {
    id: "sch-1", name: "Daily", factory_id: "articles", queue_id: "default", arm_id: "arm-2", cron_expr: "0 7 * * *", timezone: "UTC", status: "active",
    overlap_policy: "skip", batch_size: 1, priority: "normal", payload_json: "{}", next_run_at: at, last_run_at: at, last_run_id: "run_1", total_runs: 4,
    skipped_runs: 1, buffered_pending: 0, last_error: null, created_at: at, updated_at: at, upcomingRuns: [at],
  };
  const open = () =>
    HtmlScene.start(SchedulesPage, {})
      .loaded("schedules", { schedules: [schedule, { ...schedule, id: "sch-2", name: "Weekly", status: "paused" }], presets: [{ id: "h", label: "Hourly", cronExpr: "0 * * * *", description: "" }] })
      .loaded("factories", factories)
      .loaded("bandits", bandits);

  it("say when a slot waits for the last run to end", () => {
    const page = (buffered_pending: number) =>
      HtmlScene.start(SchedulesPage, {}).loaded("schedules", { schedules: [{ ...schedule, buffered_pending }], presets: [] }).loaded("factories", factories).loaded("bandits", bandits);
    const waits = text("next run waits until the last one has ended");
    page(1).expect(waits).toExist();
    page(0).expect(waits).toBeAbsent();
  });

  it("are triggered, paused, resumed and deleted by name, and link to their last run", () => {
    const triggered = TriggerScheduleCommand.make({ scheduleId: "sch-1" }).pipe(anyAnswer);
    const first = (name: string) => Locator.make(`the first ${name}`, (root) => Locator.all(root, button(name)).slice(0, 1));
    const skipped = '"Daily" skipped: its previous runs are still active';
    open().expect(text("arm: warm")).toExist().click(first("Trigger Now")).expectHas(triggered)
      .resolve(TriggerScheduleCommand, { ok: true, scheduleId: "sch-1", scheduleName: "Daily", factoryId: "articles", queueId: "default", outcome: "skipped", createdRunIds: [], nextRunAt: at })
      .sent(ToastProvider, toast.warning({ id: `sched-${skipped}`, title: skipped }));
    open().click(button("Pause")).expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-1", status: "paused" }).pipe(anyAnswer));
    open().click(button("Resume")).expectHas(UpdateScheduleCommand.make({ scheduleId: "sch-2", status: "active" }).pipe(anyAnswer));
    open().click(button("Delete Weekly")).expectHas(DeleteScheduleCommand.make({ scheduleId: "sch-2" }).pipe(anyAnswer));
    open().click(first("last: run_1")).expectHas(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId: "run_1" }, search: {} })));
  });

  it("are made from the form, which stays open with its words when the control plane refuses", () => {
    const form = () => open().click(button("New Schedule")).type(placeholder("e.g. Daily Morning Batch"), " Nightly ");
    const asked = { name: "Nightly", factoryId: "clips", queueId: "default", armId: "auto", cronExpr: "0 * * * *", timezone: "UTC", overlapPolicy: "buffer_one", batchSize: 50, payloadJson: "{}" } as const;
    form()
      .click(button("Hourly (0 * * * *)"))
      .change(choice("clips"), "clips")
      .change(choice("UTC"), "UTC")
      .change(choice("buffer_one"), "buffer_one")
      .type(placeholder("1"), "70")
      .click(button("Create Schedule"))
      .expectHas(CreateScheduleCommand.make(asked).pipe(anyAnswer))
      .fail(CreateScheduleCommand, busy)
      .sent(ToastProvider, toast.error({ id: "sched-err", title: "Schedule action failed", description: "Busy" }))
      .expect(placeholder("e.g. Daily Morning Batch")).toHaveValue(" Nightly ");
    form().type(role("textbox", { name: "Brief / Template Payload JSON" }), "{").expect(role("textbox", { name: "Brief / Template Payload JSON Invalid JSON" })).toExist().expect(button("Create Schedule")).toBeDisabled();
  });

  it("are for the first factory while none is picked, also when the factories could not be read again", () => {
    const form = open().click(button("New Schedule")).type(placeholder("e.g. Daily Morning Batch"), "Nightly").loadFailed("factories", busy);
    form.expect(role("combobox", { name: "Factory" })).toHaveValue("articles").click(button("Create Schedule")).expectHas(
      CreateScheduleCommand.make({ name: "Nightly", factoryId: "articles", queueId: "default", armId: "auto", cronExpr: "0 7 * * *", timezone: "Europe/London", overlapPolicy: "skip", batchSize: 1, payloadJson: "{}" }).pipe(anyAnswer),
    );
    open().click(button("New Schedule")).type(placeholder("e.g. Daily Morning Batch"), "Nightly").loaded("factories", []).expect(button("Create Schedule")).toBeDisabled();
  });

  it("can have an arm made for them, with the values typed for the factory's fields", () => {
    open()
      .click(button("New Schedule"))
      .click(button("New Arm from Typed Payload"))
      .type(role("textbox", { name: "Arm Slug" }), "sea")
      .type(role("textbox", { name: "Topic" }), "Tides")
      .change(role("combobox", { name: "Bandit Role" }), "mipro")
      .click(button("Create Arm & Select"))
      .expectHas(CreateBanditArmCommand.make({ factoryId: "articles", slug: "sea", role: "mipro", status: "active", configJson: '{"topic":"Tides","count":3}' }).pipe(anyAnswer));
  });

  it("show a choice that nobody made as not set, and send the first option once it is picked", () => {
    const form = () => open().click(button("New Schedule")).click(button("New Arm from Typed Payload")).type(placeholder("e.g. claude-bold-v2"), "sea");
    form().expect(choice("low")).toHaveValue("").expect(text("not set")).toExist();
    form()
      .change(choice("low"), "low")
      .click(button("Create Arm & Select"))
      .expectHas(CreateBanditArmCommand.make({ factoryId: "articles", slug: "sea", role: "explore", status: "active", configJson: '{"count":3,"effort":"low"}' }).pipe(anyAnswer));
  });
});
