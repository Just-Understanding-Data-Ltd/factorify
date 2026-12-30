import { DateTime, Equal, Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { DateRangePicker } from "@wb/components/shared/date-range-picker";
import { besideIt, focusBeside } from "@wb/components/shared/notification-rows";
import { PageName } from "@wb/components/shared/page-title";
import { LoadProblem } from "@wb/components/shared/query-view";
import { Skeleton } from "@wb/components/ui/skeleton";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { DiagnosticsView } from "@wb/features/dashboard/components/diagnostics-view";
import { FactoriesSection } from "@wb/features/dashboard/components/factories";
import { Foot } from "@wb/features/dashboard/components/foot";
import { LatestRuns } from "@wb/features/dashboard/components/latest-runs";
import { OutcomesLoading, OutcomesView } from "@wb/features/dashboard/components/outcomes-view";
import { NameField, NewQueueButton, QueueDraft, QueuesSection } from "@wb/features/dashboard/components/queues";
import { Attention, RightNow } from "@wb/features/dashboard/components/right-now";
import { WorkersSection } from "@wb/features/dashboard/components/workers";
import { daysToDiagnose } from "@wb/features/dashboard/diagnostics";
import { outcomesInWords } from "@wb/features/dashboard/outcomes";
import {
  BackupDbCommand,
  CreateQueueCommand,
  DashboardQuery,
  DrainWorkerCommand,
  DiagnosticsQuery,
  OutcomesQuery,
  QueueActionCommand,
  readAgain,
} from "@wb/features/dashboard/queries";
import { DismissCommand, NotificationsQuery } from "@wb/features/notifications/queries";
import { focusOn } from "@wb/lib/focus";
import { clock } from "@wb/lib/clock";
import { comparedDays, DateRange, dateRangeSearch, dayIn, readDateRange } from "@wb/lib/date-range";
import { Busy } from "@wb/lib/field-schemas";
import { answeredBy, lastLoaded, whyNotLoaded } from "@wb/lib/results";
import { navigatePush, WorkbenchRoute } from "@wb/lib/routes";
import { mergeUrlSearch } from "@wb/lib/table-url-state";

const DashboardMsg = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number, timeZone: Schema.String },
  ChoseRange: { range: DateRange },
  WentTo: { route: WorkbenchRoute },
  AskedAgain: {},
  OpenedFactory: { factoryId: Schema.NullOr(Schema.String) },
  DraftedQueue: { draft: Schema.NullOr(QueueDraft) },
  CreatesQueue: {},
  CreatedQueue: { id: Schema.String },
  QueueAction: { queueId: Schema.String, action: Schema.Literals(["pause", "resume"]) },
  StopsWork: { workerId: Schema.String },
  Dismisses: { alertId: Schema.String },
  Dismissed: { beside: Schema.NullOr(Schema.String) },
  BacksUp: {},
  Did: { what: Schema.String },
  Failed: { why: Schema.String },
});

const ends = answeredBy((why) => DashboardMsg.Failed({ why }));
const toNewQueue = focusOn(NewQueueButton);
const did = (what: string) => ends(() => DashboardMsg.Did({ what }));

const DashboardModel = Schema.Struct({
  /** What time it is, and where the reader is. Null until the page is up. */
  clock: Schema.NullOr(Schema.Struct({ now: Schema.Number, timeZone: Schema.String })),
  /** The new queue; null while none is being made. */
  draft: Schema.NullOr(QueueDraft),
  /** The factory whose latest run is shown. */
  openFactory: Schema.NullOr(Schema.String),
  busy: Busy,
});

/** The days that the address asks for, once it is known what day it is. */
const asked = ({ clock }: typeof DashboardModel.Type, search: Parameters<typeof readDateRange>[0]) => {
  if (clock === null) return null;
  const { now, timeZone } = clock;
  const today = dayIn(now, timeZone);
  return { today, timeZone, range: readDateRange(search, today) };
};

export const DashboardPage = Html.component({
  name: "DashboardPage",
  props: WorkbenchRoute.cases.Dashboard.fields.search,
  model: DashboardModel,
  message: DashboardMsg,
  queries: {
    snapshot: { query: DashboardQuery, args: () => ({}) },
    notifications: { query: NotificationsQuery, args: () => ({}) },
    outcomes: {
      query: OutcomesQuery,
      args: ({ model, props }) => {
        const days = asked(model, props);
        return days === null ? undefined : { range: days.range, timeZone: days.timeZone };
      },
    },
    diagnostics: {
      query: DiagnosticsQuery,
      args: ({ model, props }) => {
        const days = asked(model, props);
        const toDiagnose = days && daysToDiagnose(days.range);
        if (days === null || toDiagnose === null) return undefined;
        const compared = comparedDays(days.range);
        return { ...toDiagnose, timeZone: days.timeZone, compareFrom: compared?.from ?? null, compareTo: compared?.to ?? null };
      },
    },
  },
}).make({
  init: () => ({ clock: null, draft: null, openFactory: null, busy: false }),
  head: () => [Head.title("Dashboard · Factorify")],
  subscriptions: () => [
    clock("workbench/DashboardClock", "30 seconds", (now) => DashboardMsg.Ticked({ now, timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()) })),
  ],
  update: ($, message) =>
    DashboardMsg.match(message, {
      Ticked: ({ now, timeZone }) => $.evolve({ clock: { now, timeZone } }),
      ChoseRange: ({ range }) => $.run(navigatePush(WorkbenchRoute.Dashboard({ search: mergeUrlSearch($.props, dateRangeSearch(range)) }))),
      WentTo: ({ route }) => $.run(navigatePush(route)),
      AskedAgain: () => $.run(readAgain),
      OpenedFactory: ({ factoryId }) => $.evolve({ openFactory: factoryId }),
      DraftedQueue: ({ draft }) => {
        const drafted = $.evolve({ draft });
        if (draft === null) return drafted.run(toNewQueue);
        return $.model.draft === null ? drafted.run(focusOn(NameField)) : drafted;
      },
      CreatesQueue: () => {
        const { draft } = $.model;
        if (draft === null) return $;
        const id = draft.id.trim();
        return $.evolve({ busy: true }).run(CreateQueueCommand.make({ id, maxConcurrency: Number(draft.atOnce) }).pipe(ends(() => DashboardMsg.CreatedQueue({ id }))));
      },
      CreatedQueue: ({ id }) => {
        const title = `The queue ${id} is there`;
        return $.send(ToastProvider, toast.success({ id: `dash-${title}`, title })).evolve({ busy: false, draft: null }).run(toNewQueue);
      },
      QueueAction: ({ queueId, action }) =>
        $.evolve({ busy: true }).run(QueueActionCommand.make({ queueId, action }).pipe(did(action === "pause" ? `${queueId} is paused` : `${queueId} goes on`))),
      StopsWork: ({ workerId }) => $.evolve({ busy: true }).run(DrainWorkerCommand.make({ workerId }).pipe(did(`${workerId} takes no new work`))),
      Dismisses: ({ alertId }) => {
        const beside = besideIt(lastLoaded($.queries.notifications) ?? [], alertId);
        return $.evolve({ busy: true }).run(DismissCommand.make({ alertId }).pipe(Command.afterRefetch("5 seconds"), ends(() => DashboardMsg.Dismissed({ beside }))));
      },
      Dismissed: ({ beside }) =>
        $.send(ToastProvider, toast.success({ id: "dash-Dismissed", title: "Dismissed" })).evolve({ busy: false }).run(focusBeside(lastLoaded($.queries.notifications) ?? [], beside)),
      BacksUp: () => $.evolve({ busy: true }).run(BackupDbCommand.make({}).pipe(did("Backed up"))),
      Did: ({ what }) => $.send(ToastProvider, toast.success({ id: `dash-${what}`, title: what })).evolve({ busy: false }),
      Failed: ({ why }) => $.send(ToastProvider, toast.error({ id: "dash-err", title: "That did not work", description: why })).evolve({ busy: false }),
    }),
  view: (h, model) => {
    const { busy, clock, draft, openFactory } = model;
    const { diagnostics, notifications, outcomes, snapshot } = h.queries;
    const diagnosed = lastLoaded(diagnostics);
    const now = clock && clock.now;
    const days = asked(model, h.props);
    const data = lastLoaded(snapshot);
    const told = lastLoaded(outcomes);
    const onGo = (route: typeof WorkbenchRoute.Type) => DashboardMsg.WentTo({ route });
    const why = whyNotLoaded(snapshot) ?? whyNotLoaded(notifications) ?? whyNotLoaded(outcomes);

    return h.div.class("space-y-6").children(
      h.header.class("flex flex-wrap items-center justify-between gap-x-4 gap-y-3").children(
        PageName(h, "Dashboard"),
        h.div.class("min-h-8").children(days && DateRangePicker(h, { props: { range: days.range, today: days.today }, onEmit: { Chose: ({ range }) => DashboardMsg.ChoseRange({ range }) } })),
      ),
      data ? RightNow(h, { ...data, onGo }) : snapshot._tag === "Initial" ? Skeleton(h, { class: "h-5 w-80 max-w-full" }) : null,
      // What was read before stays below it.
      why !== null && LoadProblem(h, { title: "This page could not be brought up to date", why, onRetry: DashboardMsg.AskedAgain() }),
      Attention(h, { notifications: lastLoaded(notifications) ?? [], busy, now, onGo, onDismiss: (alertId) => DashboardMsg.Dismisses({ alertId }) }),
      told && days
        ? OutcomesView(h, outcomesInWords({ outcomes: told.outcomes, range: told.of.range, today: days.today, timeZone: told.of.timeZone }), !Equal.equals(told.of.range, days.range))
        : outcomes._tag === "Failure"
          ? null
          : OutcomesLoading(h),
      data && [
        LatestRuns(h, { ...data, total: data.analytics.bucketCounts["all"] ?? 0, now, onGo }).key("runs"),
        h.div.key("machines").class("grid grid-cols-1 items-start gap-6 xl:grid-cols-2").children(
          QueuesSection(h, {
            queues: data.queues,
            repeatedFailures: data.config.alerts.andonConsecutiveFailures,
            busy,
            draft,
            onDraft: (changed) => DashboardMsg.DraftedQueue({ draft: changed }),
            onCreate: DashboardMsg.CreatesQueue(),
            onAction: (queueId, action) => DashboardMsg.QueueAction({ queueId, action }),
          }),
          WorkersSection(h, { workers: data.workers, version: data.version, now, busy, onDrain: (workerId) => DashboardMsg.StopsWork({ workerId }) }),
        ),
        diagnosed && DiagnosticsView(h, diagnosed).key("diagnostics"),
        FactoriesSection(h, { factories: data.factories, now, opened: openFactory, onOpen: (factoryId) => DashboardMsg.OpenedFactory({ factoryId }), onGo }),
        Foot(h, { ...data, busy, onBackUp: DashboardMsg.BacksUp() }),
      ],
    );
  },
});
