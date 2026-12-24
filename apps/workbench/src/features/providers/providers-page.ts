/** The agents that factories can use: a list of them, and beside it (below it on a phone) the one that was chosen. */
import { Schedule, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Head, Router, Subscription, UiSchema, type View } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { CopyButton } from "@wb/components/shared/copy-button";
import { PageHeader } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shared/query-view";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@wb/components/ui/empty";
import { AddProvider } from "@wb/features/providers/components/add-provider";
import { ProviderList } from "@wb/features/providers/components/provider-list";
import { ProviderPanel } from "@wb/features/providers/components/provider-panel";
import { ProvidersListQuery, WorkersQuery } from "@wb/features/providers/queries";
import { machinesOf, machinesWith, standingOf } from "@wb/features/providers/standing";
import { clock } from "@wb/lib/clock";
import { refresh } from "@wb/lib/queries";
import { lastLoaded, loadedOr } from "@wb/lib/results";
import { navigateReplace, WorkbenchRoute } from "@wb/lib/routes";

const Message = UiSchema.TaggedEnum({
  Chosen: { providerId: Schema.String },
  Removed: {},
  AddAsked: {},
  AddClosed: {},
  Refreshed: {},
  PollTick: {},
  Ticked: { now: Schema.Number },
});
type Message = typeof Message.Type;

/** Where the chosen one begins. Each is only there in one of the two layouts, and what is not there is not scrolled to. */
const BesideTheList = Html.ref("BesideTheList", "div");
const BelowTheList = Html.ref("BelowTheList", "div");

const Notice = (h: Html.H<Message>, title: string, ...body: ReadonlyArray<View.Input<Message>>) =>
  h.div.attr("role", "status").class("space-y-1 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3 py-3 sm:px-4").children(
    h.p.class("text-sm font-medium").children(title),
    ...body,
  );

const START_WORKER = "pnpm factorify worker start";

const NoWorker = (h: Html.H<Message>) =>
  Notice(
    h,
    "No worker is connected",
    h.p.class("text-xs leading-relaxed text-muted-foreground").children("Agents run on the machine of a worker, and that is also where they are signed in. Until one is connected you see what was last known. Start one in Factorify's folder there:"),
    h.div.class("flex items-center gap-1 pt-1").children(h.code.class("min-w-0 rounded-md bg-foreground/[0.08] px-2 py-1 font-mono text-xs [overflow-wrap:anywhere]").children(START_WORKER), CopyButton(h, { props: { label: "Copy the command", text: START_WORKER } })),
  );

const NoWorkerForAgents = (h: Html.H<Message>) => {
  const code = (text: string) => h.code.class("rounded bg-foreground/[0.08] px-1 py-0.5 font-mono text-foreground").children(text);
  return Notice(
    h,
    "No connected worker runs agents",
    h.p.class("text-xs leading-relaxed text-muted-foreground").children("Add ", code("agent=4"), " to ", code("FACTORIFY_QUEUES"), " where one of them is started, and start it again."),
  );
};

const Unknown = (h: Html.H<Message>, providerId: string) =>
  Empty(h, { class: "border border-border/60 py-12" }).children(
    EmptyHeader(h).children(EmptyTitle(h).children(`There is no provider ${providerId}.`), EmptyDescription(h).children("It may have been removed. Choose another one, or add it again.")),
  );

export const ProvidersPage = Html.component({
  name: "ProvidersPage",
  props: WorkbenchRoute.cases.Providers.fields.search,
  model: Schema.Struct({
    isAdding: Schema.Boolean,
    /** Null until the clock was read. */
    now: Schema.NullOr(Schema.Number),
  }),
  message: Message,
  queries: {
    providers: { query: ProvidersListQuery, args: () => ({}) },
    workers: { query: WorkersQuery, args: () => ({}) },
  },
}).make({
  init: () => ({ isAdding: false, now: null }),
  head: () => [Head.title("Providers · Factorify")],
  subscriptions: () => [
    Subscription.make("workbench/ProvidersPoll", Stream.fromSchedule(Schedule.spaced("4 seconds")).pipe(Stream.map(() => Message.PollTick()))),
    clock("workbench/ProvidersClock", "1 minute", (now) => Message.Ticked({ now })),
  ],
  update: {
    Chosen: ($, { providerId }) =>
      $.evolve({ isAdding: false }).run(
        Router.patchSearch(WorkbenchRoute, WorkbenchRoute.Providers({ search: $.props }), { provider: providerId }, { history: "push" }).pipe(Command.asNoop),
        HtmlCommand.scrollIntoView(BelowTheList, () => undefined, { block: "start" }).pipe(Command.asNoop),
        HtmlCommand.scrollIntoView(BesideTheList, () => undefined, { block: "nearest" }).pipe(Command.asNoop),
      ),
    // The address must not go on naming it: the back button would lead to one that is gone.
    Removed: ($) => $.run(navigateReplace(WorkbenchRoute.Providers({ search: {} }))),
    AddAsked: ($) => $.evolve({ isAdding: true }),
    AddClosed: ($) => $.evolve({ isAdding: false }),
    Refreshed: ($) => $.run(refresh("providers")),
    PollTick: ($) => (loadedOr($.queries.providers, []).some(({ activeOAuthFlow }) => activeOAuthFlow !== null) ? $.run(refresh("providers")) : $.model),
    // A limit starts again, and what was heard of one gets too old, without anybody telling the page.
    Ticked: ($, { now }) => ($.model.now === null ? $.evolve({ now }) : $.evolve({ now }).run(refresh("providers"))),
  },
  view: (h, model) => {
    const both = AsyncResult.all({ providers: h.queries.providers, workers: h.queries.workers });
    const loaded = lastLoaded(both);
    const header = PageHeader(h, { title: "Providers", text: "The agents your factories can use, and how each one is signed in.", onRefresh: Message.Refreshed() });
    const page = h.div.class("@container/providers mx-auto max-w-5xl space-y-6");
    // What was read before stays under a failure: somebody may be typing a key or a code.
    const problem = loaded === null || AsyncResult.isFailure(both) ? QueryView(h, both, { errorTitle: "The providers could not be read", onRetry: Message.Refreshed(), render: () => h.div }) : null;
    if (loaded === null) return page.children(header, problem);

    const { providers, workers } = loaded;
    const machines = machinesOf(workers);
    const rows = providers.map((provider) => ({ provider, standing: standingOf(provider, providers, machines) }));
    const wanted = h.props.provider;
    const chosen = wanted === undefined ? rows[0] : rows.find(({ provider }) => provider.providerId === wanted);
    return page.children(
      header,
      problem,
      machines.length > 0 ? null : workers.some(({ status }) => status === "online") ? NoWorkerForAgents(h) : NoWorker(h),
      // By its key it stays what it was when one of those above comes or goes, with what is typed in it.
      h.div.key("providers").class("grid items-start gap-x-8 gap-y-9 @min-[44rem]/providers:grid-cols-[17rem_minmax(0,1fr)]").children(
        ProviderList(h, { rows, chosenId: chosen?.provider.providerId, onChoose: (providerId) => Message.Chosen({ providerId }), onAdd: Message.AddAsked() }),
        h.div.class("min-w-0").children(
          h.div.ref(BelowTheList).class("scroll-mt-20 @min-[44rem]/providers:hidden"),
          h.div.ref(BesideTheList).class("hidden h-px scroll-mt-6 @min-[44rem]/providers:block"),
          chosen === undefined
            ? Unknown(h, wanted ?? "")
            : ProviderPanel(h, {
                key: chosen.provider.providerId,
                props: { ...chosen, machines, withAgent: machinesWith(chosen.provider, providers, machines), now: model.now },
                onEmit: { Removed: () => Message.Removed() },
              }),
        ),
      ),
      model.isAdding
        ? AddProvider(h, {
            props: { takenIds: providers.map(({ providerId }) => providerId) },
            onEmit: { Closed: () => Message.AddClosed(), Added: ({ providerId }) => Message.Chosen({ providerId }) },
          })
        : null,
    );
  },
});
