import { Clock, Schema, Stream } from "effect";
import { Head, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { counted } from "@factorify/application/control-plane/schemas";
import { PageHeader } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shared/query-view";
import { SettingsGroup } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { AlertDialog } from "@wb/components/ui/dialog";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { ActionToast, scheduleTriggerToast } from "@wb/features/schedules/action-outcome";
import { actionsId } from "@wb/features/schedules/components/list-row";
import { ScheduleForm } from "@wb/features/schedules/components/schedule-form";
import { ScheduleRow } from "@wb/features/schedules/components/schedule-row";
import { DeleteScheduleCommand, SchedulesQuery, TriggerScheduleCommand, UpdateScheduleCommand } from "@wb/features/schedules/queries";
import { NEW_TIMING, type TimingChoice, TimingChoiceSchema } from "@wb/features/schedules/timing-choice";
import { WebhooksSection } from "@wb/features/schedules/webhooks-section";
import { Icon } from "@wb/lib/icon";
import { CalendarDaysIcon, PlusIcon } from "@wb/lib/icons";
import { FactoriesQuery, refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import type { WorkflowScheduleRow } from "@wb/lib/types";

const ScheduleSchema = cp.schedules.listSchedules.output.fields.schedules.value;

export const SchedulesMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
  Refreshed: {},
  /** To make one that starts from these times. */
  Began: { timing: TimingChoiceSchema },
  /** To change one. */
  Edited: { schedule: ScheduleSchema },
  ClosedForm: {},
  OpenedMenu: { scheduleId: Schema.String },
  ClosedMenu: {},
  Switched: { scheduleId: Schema.String, on: Schema.Boolean },
  RanNow: { schedule: ScheduleSchema },
  AskedToDelete: { schedule: ScheduleSchema },
  KeptIt: {},
  Deleted: { schedule: ScheduleSchema },
  Done: { scheduleId: Schema.String, toast: Schema.NullOr(ActionToast) },
  Failed: { scheduleId: Schema.String, why: Schema.String },
});
const Message = SchedulesMessage;
const endsFor = (scheduleId: string) => answeredBy((why) => Message.Failed({ scheduleId, why }));

/** Schedules that people often want, to start from while there is none. */
const EXAMPLES: ReadonlyArray<{ readonly title: string; readonly text: string; readonly timing: TimingChoice }> = [
  { title: "Every weekday morning", text: "Monday to Friday at 07:00", timing: { ...NEW_TIMING, repeat: "weekdays" } },
  { title: "Once a week", text: "Mondays at 09:00", timing: { ...NEW_TIMING, repeat: "weekly", time: "09:00" } },
  { title: "Every hour", text: "On the hour, day and night", timing: { ...NEW_TIMING, repeat: "hourly" } },
];

/** The id of the button that makes a new one, to which the focus goes when there is no row to return to. */
const NEW_SCHEDULE = "new-schedule";

/** Where this page was opened. */
const ownOrigin = (): string => (typeof location === "undefined" ? "" : location.origin);

const whatStays = ({ total_runs: total }: WorkflowScheduleRow): string =>
  total === 0 ? "It has not started a run yet." : `It starts no more runs. The ${total === 1 ? "run that it has started stays" : `${counted(total, "run")} that it has started stay`}.`;

const NoSchedules = <Msg>(h: Html.H<Msg>, onBegin: (timing: TimingChoice) => Msg) =>
  h.div.class("space-y-5 px-4 py-10 text-center").children(
    h.div.class("space-y-1").children(
      Icon(h, CalendarDaysIcon, { class: "mx-auto mb-3 size-6 text-muted-foreground" }),
      h.h2.class("text-sm font-medium text-foreground").children("No schedules yet"),
      h.p.class("mx-auto max-w-md text-sm text-muted-foreground").children("A schedule starts runs of a factory at the times you choose. Begin with one of these, or with your own."),
    ),
    h.div.class("mx-auto grid max-w-2xl gap-2 text-left sm:grid-cols-3").children(
      EXAMPLES.map(({ title, text, timing }) =>
        h.button
          .key(title)
          .attr("type", "button")
          .class("rounded-lg border border-border/60 bg-card/40 px-3 py-2.5 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50")
          .on("click", () => onBegin(timing))
          .children(h.span.class("block text-sm font-medium text-foreground").children(title), h.span.class("block text-xs text-muted-foreground").children(text)),
      ),
    ),
  );

export const SchedulesPage = Html.component({
  name: "SchedulesPage",
  props: Schema.Struct({}),
  model: Schema.Struct({
    /** Null until the clock was read. */
    now: Schema.NullOr(Schema.Number),
    form: Schema.NullOr(Schema.Struct({ saved: Schema.NullOr(ScheduleSchema), timing: TimingChoiceSchema })),
    /** The schedule whose menu is open. */
    menu: Schema.NullOr(Schema.String),
    /** The one that somebody is asked about before it is deleted, and why it was not when they said so. */
    deleting: Schema.NullOr(Schema.Struct({ schedule: ScheduleSchema, refusal: Schema.NullOr(Schema.String) })),
    /** Those that something is being done with. */
    busy: Schema.Array(Schema.String),
  }),
  message: Message,
  queries: {
    schedules: { query: SchedulesQuery, args: () => ({}) },
    factories: { query: FactoriesQuery, args: () => ({}) },
  },
}).make({
  init: () => ({ now: null, form: null, menu: null, deleting: null, busy: [] }),
  head: () => [Head.title("Schedules · Factorify")],
  subscriptions: () => [
    Subscription.make(
      "schedules/clock",
      Stream.tick("30 seconds").pipe(
        Stream.mapEffect(() => Clock.currentTimeMillis),
        Stream.map((now) => Message.Ticked({ now })),
      ),
    ),
  ],
  update: ($, message) => {
    const doing = (scheduleId: string) => $.evolve({ menu: null, busy: [...$.model.busy, scheduleId] });
    const done = (scheduleId: string) => ({ busy: $.model.busy.filter((id) => id !== scheduleId) });
    return Message.match(message, {
      Ticked: ({ now }) => $.evolve({ now }),
      Refreshed: () => $.run(refresh("all")),
      Began: ({ timing }) => $.evolve({ form: { saved: null, timing } }),
      Edited: ({ schedule }) => $.evolve({ menu: null, form: { saved: schedule, timing: NEW_TIMING } }),
      ClosedForm: () => $.evolve({ form: null }),
      OpenedMenu: ({ scheduleId }) => $.evolve({ menu: scheduleId }),
      ClosedMenu: () => $.evolve({ menu: null }),
      Switched: ({ scheduleId, on }) =>
        doing(scheduleId).run(UpdateScheduleCommand.make({ scheduleId, status: on ? "active" : "paused" }).pipe(endsFor(scheduleId)(() => Message.Done({ scheduleId, toast: null })))),
      RanNow: ({ schedule: { id, name } }) =>
        doing(id).run(TriggerScheduleCommand.make({ scheduleId: id }).pipe(endsFor(id)((outcome) => Message.Done({ scheduleId: id, toast: scheduleTriggerToast(name, outcome) })))),
      AskedToDelete: ({ schedule }) => $.evolve({ menu: null, deleting: { schedule, refusal: null } }),
      KeptIt: () => $.evolve({ deleting: null }),
      Deleted: ({ schedule }) => {
        const { id, name } = schedule;
        return doing(id).evolve({ deleting: { schedule, refusal: null } })
          .run(DeleteScheduleCommand.make({ scheduleId: id }).pipe(endsFor(id)(() => Message.Done({ scheduleId: id, toast: { tone: "success", message: `Deleted "${name}"` } }))));
      },
      Done: ({ scheduleId, toast: said }) => {
        const next = $.evolve({ ...done(scheduleId), ...($.model.deleting?.schedule.id === scheduleId ? { deleting: null } : {}) });
        return said === null ? next : next.send(ToastProvider, toast[said.tone]({ id: "schedule-done", title: said.message }));
      },
      Failed: ({ scheduleId, why }) => {
        const { deleting } = $.model;
        // Nothing else can be done with one while it is asked whether to delete it.
        return deleting?.schedule.id === scheduleId
          ? $.evolve({ ...done(scheduleId), deleting: { ...deleting, refusal: `It was not deleted. ${why}` } })
          : $.send(ToastProvider, toast.error({ id: "schedule-error", title: "That did not work", description: why })).evolve(done(scheduleId));
      },
    });
  },
  view: (h, { now, form, menu, deleting, busy }) => {
    const factories = lastLoaded(h.queries.factories) ?? [];
    return h.div.class("space-y-8").children(
      h.div.class("space-y-4").children(
        PageHeader(h, {
          title: "Schedules",
          text: "Runs that start by themselves: at the times you choose, or when another app calls.",
          onRefresh: Message.Refreshed(),
          actions: [
            Button(h, { size: "xs" })
              .attr("id", NEW_SCHEDULE)
              .on("click", () => Message.Began({ timing: NEW_TIMING }))
              .children(Icon(h, PlusIcon, { class: "size-3.5" }), "New schedule"),
          ],
        }),
        QueryView(h, h.queries.schedules, {
          errorTitle: "The schedules could not be loaded",
          onRetry: Message.Refreshed(),
          render: ({ schedules }) =>
            SettingsGroup(h).children(
              schedules.length === 0
                ? NoSchedules(h, (timing) => Message.Began({ timing }))
                : h.ul.class("divide-y divide-border/50").children(
                    now !== null && schedules.map((schedule) =>
                      ScheduleRow(h, {
                        schedule,
                        now,
                        factory: factories.find(({ id }) => id === schedule.factory_id),
                        busy: busy.includes(schedule.id),
                        menuOpen: menu === schedule.id,
                        onMenu: (opened) => (opened ? Message.OpenedMenu({ scheduleId: schedule.id }) : Message.ClosedMenu()),
                        onAction: (action) =>
                          action === "run" ? Message.RanNow({ schedule }) : action === "edit" ? Message.Edited({ schedule }) : Message.AskedToDelete({ schedule }),
                        onSwitch: (on) => Message.Switched({ scheduleId: schedule.id, on }),
                      }),
                    ),
                  ),
            ),
        }),
      ),
      now === null ? null : WebhooksSection(h, { props: { now, origin: ownOrigin() } }),
      form === null || now === null ? null : ScheduleForm(h, { key: "schedule form", props: { now, saved: form.saved, timing: form.timing }, onEmit: () => Message.ClosedForm() }),
      deleting === null
        ? null
        : AlertDialog(h, {
            title: `Delete "${deleting.schedule.name}"?`,
            text: whatStays(deleting.schedule),
            action: "Delete",
            busy: busy.includes(deleting.schedule.id),
            refusal: deleting.refusal,
            returnTo: busy.includes(deleting.schedule.id) ? NEW_SCHEDULE : actionsId(deleting.schedule.id),
            onConfirm: Message.Deleted({ schedule: deleting.schedule }),
            onCancel: Message.KeptIt(),
          }),
    );
  },
});
