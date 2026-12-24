import { counted } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ChoiceFilter, FactoryFilter, SearchFilter } from "@wb/components/shared/factory-filter";
import { PageHeader } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shared/query-view";
import { factoryName } from "@wb/components/shared/run-columns";
import { Button } from "@wb/components/ui/button";
import { DataTable } from "@wb/components/ui/data-table";
import { AlertDialog } from "@wb/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@wb/components/ui/empty";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { ArmAgentsModal } from "@wb/features/bandits/components/arm-agents-modal";
import { ArmChoice, whatDecays } from "@wb/features/bandits/components/arm-choice";
import { armColumns, armWords, chanceOf, configOf } from "@wb/features/bandits/components/arm-columns";
import { GepaPanel } from "@wb/features/bandits/components/gepa-panel";
import { ProviderPacingCard } from "@wb/features/bandits/components/provider-pacing-card";
import {
  BanditsQuery,
  CreateBanditArmCommand,
  CreateProposalCommand,
  DecayBanditsCommand,
  DecideProposalCommand,
  SampleBanditCommand,
} from "@wb/features/bandits/queries";
import { ProvidersListQuery } from "@wb/features/providers/queries";
import { AnnotationsQuery } from "@wb/features/review/queries";
import { armLike, nameLike, namesTaken } from "@wb/lib/arm-agents";
import { rowsMatching } from "@wb/lib/data-table-utils";
import { FactoriesQuery, refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded, loadedOr } from "@wb/lib/results";
import { navigatePush, navigateReplace, navigateTable, WorkbenchRoute } from "@wb/lib/routes";
import { statusWords } from "@wb/lib/run-status";
import { mergeUrlSearch, readTableUrlState, TableChange } from "@wb/lib/table-url-state";
import type { BanditArmRow, BanditsPageData } from "@wb/lib/types";
import { notBusy } from "@wb/lib/utils";

/** What old results are worth after they were made to count less. */
const KEPT = 0.95;

const BanditsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  SearchInput: { value: Schema.String },
  FilterFactory: { value: Schema.String },
  FilterArm: { value: Schema.String },
  ClearFilters: {},
  TableChanged: { change: TableChange },
  DrawArm: { factoryId: Schema.String },
  AskToDecay: {},
  DecayResults: { factoryId: Schema.optional(Schema.String) },
  KeepResults: {},
  ProposeInstructions: { factoryId: Schema.String },
  DecideCandidate: { proposalId: Schema.String, slug: Schema.String, decision: Schema.Literals(["activate", "retire"]) },
  EditAgents: { armId: Schema.String },
  ArmSlugChanged: { slug: Schema.String },
  ArmConfigChanged: { config: Schema.JsonObject },
  SaveArm: {},
  ArmSaved: { slug: Schema.String },
  CloseAgents: {},
  ActionSucceeded: { message: Schema.String, detail: Schema.optional(Schema.String) },
  ActionFailed: { message: Schema.String },
});

const ends = answeredBy((message) => BanditsMsg.ActionFailed({ message }));
const did = (message: string, detail?: string) => BanditsMsg.ActionSucceeded({ message, detail });

/** The arm in the address, if there is one of that id. */
const chosenArm = (arms: ReadonlyArray<BanditArmRow>, id: string | undefined) => arms.find((arm) => arm.id === id);

export const BanditsPage = Html.component({
  name: "BanditsPage",
  props: WorkbenchRoute.cases.Bandits.fields.search,
  model: Schema.Struct({
    /** The arm that another is made from, and how the agents of that one are set so far. */
    editing: Schema.NullOr(Schema.Struct({ armId: Schema.String, slug: Schema.String, config: Schema.JsonObject })),
    /** Whether the reader is asked if old results should count less, which can't be undone. */
    isAsking: Schema.Boolean,
    busy: Schema.Boolean,
    /** Why what the open dialog asked for was not done, until something is changed in it. */
    refusal: Schema.NullOr(Schema.String),
  }),
  message: BanditsMsg,
  queries: {
    /** All arms: the filters leave out rows of the page, which needs the others to offer them. */
    data: { query: BanditsQuery, args: () => ({}) },
    factories: { query: FactoriesQuery, args: () => ({}) },
    /** Only for how often the judge agrees with people, which comes with any page of them. */
    annotations: { query: AnnotationsQuery, args: ({ props }) => ({ factoryId: props.factory, limit: "1" }), dropPrevious: true },
    providers: { query: ProvidersListQuery, args: () => ({}) },
  },
  restore: notBusy,
}).make({
  init: () => ({ editing: null, isAsking: false, busy: false, refusal: null }),
  head: () => [Head.title("Bandits · Factorify")],
  update: ($, message) => {
    /** The page with one filter changed, from its first page. */
    const filtered = (change: { readonly [filter: string]: string | undefined }) => WorkbenchRoute.Bandits({ search: mergeUrlSearch({ ...$.props, page: undefined }, change) });
    const arms = lastLoaded($.queries.data)?.arms ?? [];
    const { busy, editing, isAsking } = $.model;
    return BanditsMsg.match(message, {
      // The page also shows the factories and what people said, which are read by themselves.
      Refresh: () => $.run(refresh("all")),
      SearchInput: ({ value }) => $.run(navigateReplace(filtered({ q: value }))),
      FilterFactory: ({ value }) => $.run(navigatePush(filtered({ factory: value, arm: undefined }))),
      FilterArm: ({ value }) => $.run(navigatePush(filtered({ factory: chosenArm(arms, value)?.factory_id ?? $.props.factory, arm: value }))),
      ClearFilters: () => $.run(navigatePush(filtered({ q: undefined, factory: undefined, arm: undefined }))),
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Bandits({ search: mergeUrlSearch($.props, change.search) }))),
      DrawArm: ({ factoryId }) =>
        $.evolve({ busy: true }).run(
          SampleBanditCommand.make({ factoryId }).pipe(
            ends(({ selected: { arm, pacing, reason } }) => {
              const usual = chosenArm(arms, pacing?.insteadOf);
              const why = reason === "floor" ? "It has had fewer runs than its share, so it goes first." : "It was drawn by how well each arm does, so another draw can end otherwise.";
              return did(`This time it is "${arm.slug}"`, `${why}${usual ? ` Without pacing it would have been "${usual.slug}".` : ""} No run was started.`);
            }),
          ),
        ),
      AskToDecay: () => $.evolve({ isAsking: true, refusal: null }),
      KeepResults: () => $.evolve({ isAsking: false }),
      DecayResults: ({ factoryId }) =>
        $.evolve({ busy: true, refusal: null }).run(
          DecayBanditsCommand.make({ ...(factoryId ? { factoryId } : {}), decayFactor: KEPT }).pipe(ends(({ updatedArms }) => did(`The old results of ${counted(updatedArms, "arm")} count less now`))),
        ),
      ProposeInstructions: ({ factoryId }) =>
        $.evolve({ busy: true }).run(
          CreateProposalCommand.make({ factoryId }).pipe(ends(({ agent, notice }) => did(`An agent works on better instructions for ${agent}`, notice ?? "They come as a candidate, which you can then activate or retire here."))),
        ),
      DecideCandidate: ({ proposalId, slug, decision }) =>
        $.evolve({ busy: true }).run(
          DecideProposalCommand.make({ proposalId, decision }).pipe(ends(() => did(decision === "activate" ? `New runs may now use "${slug}"` : `Retired "${slug}"`))),
        ),
      EditAgents: ({ armId }) => {
        const arm = chosenArm(arms, armId);
        return arm ? $.evolve({ editing: { armId, slug: nameLike(arm.slug, namesTaken(arms, arm.factory_id)), config: configOf(arm) }, refusal: null }) : $;
      },
      ArmSlugChanged: ({ slug }) => (editing ? $.evolve({ editing: { ...editing, slug }, refusal: null }) : $),
      ArmConfigChanged: ({ config }) => (editing ? $.evolve({ editing: { ...editing, config }, refusal: null }) : $),
      CloseAgents: () => $.evolve({ editing: null }),
      SaveArm: () => {
        const arm = chosenArm(arms, editing?.armId);
        if (!editing || !arm || busy) return $;
        return $.evolve({ busy: true, refusal: null }).run(
          CreateBanditArmCommand.make(armLike(arm, editing.slug, editing.config)).pipe(ends((saved) => BanditsMsg.ArmSaved({ slug: saved.arm.slug }))),
        );
      },
      ArmSaved: ({ slug }) =>
        $.send(ToastProvider, toast.success({ id: `arm-${slug}`, title: `Created arm "${slug}"` })).evolve({ busy: false, editing: null }),
      ActionSucceeded: ({ message: title, detail }) =>
        $.send(ToastProvider, toast.success({ id: `ban-${title}`, title, ...(detail === undefined ? {} : { description: detail }) })).evolve({ busy: false, isAsking: false }),
      ActionFailed: ({ message: why }) =>
        isAsking || editing !== null
          ? $.evolve({ busy: false, refusal: why })
          : $.send(ToastProvider, toast.error({ id: "ban-err", title: "That did not work", description: why })).evolve({ busy: false }),
    });
  },
  view: (h, model) => {
    const { arm: armId, q = "" } = h.props;
    const factories = lastLoaded(h.queries.factories) ?? [];
    const everyArm = lastLoaded(h.queries.data)?.arms ?? [];
    // An arm belongs to one factory, which an address that names only the arm need not say.
    const factoryId = h.props.factory ?? chosenArm(everyArm, armId)?.factory_id;
    const ofWhich = factoryId ? factoryName(factories, factoryId) : null;
    const ofFactory = everyArm.filter((arm) => !factoryId || arm.factory_id === factoryId);
    /** The arms that the filters and the search leave: the chosen one, if one is chosen, and any other that goes with it. */
    const found = (goesWith?: (arm: BanditArmRow) => boolean) =>
      rowsMatching(
        ofFactory.filter((arm) => !armId || arm.id === armId || goesWith?.(arm)),
        q,
        (arm) => armWords(arm, factories),
      );

    const filters = h.div.class("flex flex-wrap items-center gap-2").children(
      SearchFilter(h, "Search arms", q, ({ value }) => BanditsMsg.SearchInput({ value })),
      FactoryFilter(h, factories, factoryId, ({ value }) => BanditsMsg.FilterFactory({ value })),
      ChoiceFilter(h, {
        label: "Arm",
        all: "All arms",
        choices: ofFactory.map(({ factory_id: owner, id, slug, status }) => ({
          value: id,
          label: status === "active" ? slug : `${slug} (${statusWords(status)})`,
          group: factoryId ? undefined : factoryName(factories, owner),
        })),
        value: armId,
        onChange: ({ value }) => BanditsMsg.FilterArm({ value }),
        class: "w-40 sm:w-52",
      }),
    );

    const nothing = (isFiltered: boolean) =>
      Empty(h, { class: "border border-border/60 py-10" }).children(
        EmptyHeader(h).children(
          EmptyTitle(h).children(isFiltered ? "No arm matches these filters" : "No arms yet"),
          isFiltered ? null : EmptyDescription(h).children("Give a factory arms in its code, and load it again. Its new runs are then shared out between them."),
        ),
        isFiltered && Button(h, { variant: "outline", size: "sm" }).on("click", () => BanditsMsg.ClearFilters()).children("Clear filters"),
      );

    const table = (arms: ReadonlyArray<BanditArmRow>) => {
      const rows = found();
      if (rows.length === 0) return nothing(arms.length > 0);
      return DataTable(h, {
        // Rows that the order leaves level, such as those of one factory, have the best first.
        rows: [...rows].sort((a, b) => (chanceOf(b) ?? -1) - (chanceOf(a) ?? -1)),
        rowKey: (arm) => arm.id,
        columns: armColumns<typeof BanditsMsg.Type>(h, {
          arms,
          factories,
          onTryOthers: ({ id }) => BanditsMsg.EditAgents({ armId: id }),
        }),
        noun: "arm",
        url: readTableUrlState(h.props, "factory", "asc"),
        onChange: (change) => BanditsMsg.TableChanged({ change }),
      });
    };

    const dialog = ({ arms }: BanditsPageData) => {
      const { editing } = model;
      const arm = chosenArm(arms, editing?.armId);
      return (
        editing &&
        arm &&
        ArmAgentsModal(h, {
          arm,
          factory: factoryName(factories, arm.factory_id),
          taken: namesTaken(arms, arm.factory_id),
          agents: factories.find(({ id }) => id === arm.factory_id)?.agents ?? [],
          providers: loadedOr(h.queries.providers, []),
          slug: editing.slug,
          config: editing.config,
          saving: model.busy,
          refusal: model.refusal,
          onSlug: (slug) => BanditsMsg.ArmSlugChanged({ slug }),
          onConfig: (config) => BanditsMsg.ArmConfigChanged({ config }),
          onSave: BanditsMsg.SaveArm(),
          onClose: BanditsMsg.CloseAgents(),
        })
      );
    };

    return h.div.class("space-y-4").children(
      PageHeader(h, {
        title: "Bandits",
        text: "Each way a factory can do its work is an arm. The better an arm does, the more of the new runs it gets.",
        onRefresh: BanditsMsg.Refresh(),
      }),
      filters,
      QueryView(h, h.queries.data, {
        errorTitle: "The arms can't be read",
        onRetry: BanditsMsg.Refresh(),
        render: (data) =>
          h.div.class("space-y-8").children(
            table(data.arms),
            ProviderPacingCard(h, { props: {} }),
            GepaPanel(h, {
              gepa: data.gepa,
              factories,
              onlyFactory: factoryId,
              arms: data.arms,
              shown: found((arm) => arm.parent_arm_id === armId),
              busy: model.busy,
              onPropose: (id) => BanditsMsg.ProposeInstructions({ factoryId: id }),
              onDecide: (proposalId, slug, decision) => BanditsMsg.DecideCandidate({ proposalId, slug, decision }),
            }),
            ArmChoice(h, {
              factory: ofWhich,
              alignment: lastLoaded(h.queries.annotations)?.alignment ?? null,
              busy: model.busy,
              onDraw: BanditsMsg.DrawArm({ factoryId: factoryId ?? "" }),
              onDecay: BanditsMsg.AskToDecay(),
            }),
            dialog(data),
            model.isAsking &&
              AlertDialog(h, {
                title: "Take 5% off the old results?",
                text: `${whatDecays(ofWhich)} This can't be undone.`,
                action: "Take 5% off",
                busy: model.busy,
                refusal: model.refusal && `Nothing was taken off. ${model.refusal}`,
                onConfirm: BanditsMsg.DecayResults({ factoryId }),
                onCancel: BanditsMsg.KeepResults(),
              }),
          ),
      }),
    );
  },
});
