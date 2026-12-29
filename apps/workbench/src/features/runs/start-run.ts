/** Starting a run by hand: of which factory, what it is called, what it is given and with which arm. */
import { Option, Schema } from "effect";
import { UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { StartValuesFields } from "@wb/components/shared/start-values-fields";
import { FormDialog } from "@wb/components/ui/dialog";
import { Input } from "@wb/components/ui/input";
import { LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { BanditsQuery } from "@wb/features/bandits/queries";
import { PushRunCommand, QueuesQuery } from "@wb/features/queues/queries";
import { ReviewQuery } from "@wb/features/review/queries";
import { RunsListQuery } from "@wb/features/runs/queries";
import { chosenFactory, factoryChoices } from "@wb/lib/factory-choice";
import { Busy, NullableString, optStr } from "@wb/lib/field-schemas";
import { fmtList } from "@wb/lib/format";
import { FactoriesQuery } from "@wb/lib/queries";
import { answeredBy, loadedOr } from "@wb/lib/results";
import { openRun, plainClick, runHref, WorkbenchRoute } from "@wb/lib/routes";
import { fieldLabel, inputFieldsOf, missingIn, type StartField, startOf, type StartValues, StartValuesSchema, valuesIn, wrongIn } from "@wb/lib/start-values";
import type { FactoryRow } from "@wb/lib/types";

const Message = UiSchema.TaggedEnum({
  PickedFactory: { value: Schema.String },
  TypedTitle: { value: Schema.String },
  PickedArm: { value: Schema.String },
  PickedQueue: { value: Schema.String },
  /** What the last run was given is known, or will not be. */
  LookedUp: {},
  /** What it is given is another, or written the other way. */
  Gave: { start: StartValuesSchema },
  Submitted: {},
  Started: { answer: cp.queues.pushToQueue.output },
  NotStarted: { why: Schema.String },
  OpenedTwin: { runId: Schema.String },
  Closed: {},
});
const ends = answeredBy((why) => Message.NotStarted({ why }));

export const StartRunEvents = UiSchema.TaggedEnum({ Closed: {} });

/** Where runs go while nothing says otherwise. */
const USUAL_QUEUE = "default";
const decodeInput = Schema.decodeUnknownOption(Schema.JsonObject);

/** The factories that runs can be started of: one without a workflow has nothing to carry them out. */
export const startable = (factories: ReadonlyArray<FactoryRow>) => factories.filter(({ workflow_name: workflow }) => workflow !== null);
const factoryAt = (factories: ReadonlyArray<FactoryRow>, id: string) => chosenFactory(id, startable(factories));

/** What would be sent. As JSON that is what it says, and not what was half typed into a field before. */
const asSent = (start: StartValues): StartValues => (start.way === "json" ? { ...start, typed: {} } : start);

/** The input as it stands, unless something in it cannot be read or is missing. */
const inputFrom = (start: StartValues | null, fields: ReadonlyArray<StartField>): Schema.JsonObject | undefined => {
  if (start === null) return undefined;
  const sent = asSent(start);
  return missingIn(sent, fields).length > 0 || Object.keys(wrongIn(sent, fields)).length > 0 ? undefined : valuesIn(sent.text);
};

export const StartRun = Html.component({
  name: "StartRun",
  props: Schema.Struct({
    /** The factory that is chosen at first. */
    factoryId: optStr,
    /** The workspace that the run is put in: the one whose runs are in view. */
    workspaceId: optStr,
  }),
  model: Schema.Struct({
    factoryId: Schema.String,
    title: Schema.String,
    /** None lets Factorify choose. */
    armId: Schema.String,
    /** None is the queue its last run was in. */
    queueId: Schema.String,
    /** What it is given. Null until it is known what the last run of the factory was. */
    start: Schema.NullOr(StartValuesSchema),
    /** What there has been a value for: it has a field, also when the workflow says nothing of it. */
    seen: Schema.JsonObject,
    /** The last run of the factory, and how much is known of what that was given. */
    like: Schema.NullOr(Schema.Struct({ title: Schema.String, queueId: Schema.String, given: Schema.Literals(["something", "nothing", "unknown"]) })),
    isStarting: Busy,
    /** Why nothing was started the last time. */
    refusal: NullableString,
    /** The run that there is already with this title and input. */
    twin: NullableString,
  }),
  message: Message,
  events: StartRunEvents,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    arms: { query: BanditsQuery, args: () => ({}) },
    queues: { query: QueuesQuery, args: () => ({}) },
    last: {
      query: RunsListQuery,
      args: ({ model, queries }) => {
        const factory = factoryAt(loadedOr(queries.factories, []), model.factoryId);
        return factory && { factoryId: factory.id, rootsOnly: true, limit: 1 };
      },
      dropPrevious: true,
      onChange: () => Message.LookedUp(),
    },
    given: {
      query: ReviewQuery,
      args: ({ queries }) => {
        const run = loadedOr(queries.last, null)?.runs[0];
        return run && { runId: run.id };
      },
      dropPrevious: true,
      onChange: () => Message.LookedUp(),
    },
  },
}).make({
  init: ({ props }) => ({ factoryId: props.factoryId ?? "", title: "", armId: "", queueId: "", start: null, seen: {}, like: null, isStarting: false, refusal: null, twin: null }),
  update: ($, message) => {
    const { seen, start, title } = $.model;
    const factory = factoryAt(loadedOr($.queries.factories, []), $.model.factoryId);
    const asItWas = $.evolve({});
    /** The form with something changed, about which nothing has been said yet. */
    const changed = (change: Partial<typeof $.model>) => $.evolve({ ...change, refusal: null, twin: null });
    return Message.match(message, {
      PickedFactory: ({ value }) => changed({ factoryId: value, armId: "", queueId: "", start: null, seen: {}, like: null }),
      TypedTitle: ({ value }) => changed({ title: value }),
      PickedArm: ({ value }) => changed({ armId: value }),
      PickedQueue: ({ value }) => changed({ queueId: value }),
      LookedUp: () => {
        const { last } = $.queries;
        const run = loadedOr(last, null)?.runs[0];
        // What is there already may be the reader's own words.
        if (start !== null || last._tag === "Initial" || (run !== undefined && $.queries.given._tag === "Initial")) return asItWas;
        const given = Option.getOrUndefined(decodeInput(loadedOr($.queries.given, null)?.run.input));
        const isUnknown = given === undefined && inputFieldsOf(factory, {}).length === 0;
        return $.evolve({
          like: run === undefined ? null : { title: run.title || run.id, queueId: run.queue_id, given: given === undefined ? "unknown" : Object.keys(given).length > 0 ? "something" : "nothing" },
          start: isUnknown ? { way: "json", text: "", typed: {} } : startOf(JSON.stringify(given ?? {}, null, 2)),
          seen: given ?? {},
        });
      },
      Gave: ({ start: given }) => changed({ start: given, seen: given.way === start?.way ? seen : { ...seen, ...valuesIn(given.text) } }),
      Submitted: () => {
        const input = inputFrom(start, inputFieldsOf(factory, seen));
        if (factory === undefined || input === undefined || title.trim() === "" || $.model.isStarting) return asItWas;
        const { armId, like, queueId } = $.model;
        return changed({ isStarting: true }).run(
          PushRunCommand.make({
            queueId: queueId || (like?.queueId ?? USUAL_QUEUE),
            factoryId: factory.id,
            ...(armId ? { armId } : {}),
            ...($.props.workspaceId ? { workspaceId: $.props.workspaceId } : {}),
            items: [{ title: title.trim(), payloadJson: JSON.stringify(input) }],
          }).pipe(ends((answer) => Message.Started({ answer }))),
        );
      },
      Started: ({ answer: { duplicateRunIds, enqueued } }) => {
        const [made] = enqueued;
        const [twin = null] = duplicateRunIds;
        return made === undefined ? $.evolve({ isStarting: false, twin }) : $.emit(StartRunEvents.Closed()).run(openRun(made));
      },
      NotStarted: ({ why }) => $.evolve({ isStarting: false, refusal: why }),
      OpenedTwin: ({ runId }) => $.emit(StartRunEvents.Closed()).run(openRun(runId)),
      Closed: () => $.emit(StartRunEvents.Closed()),
    });
  },
  view: (h, model) => {
    const { armId, isStarting, like, refusal, seen, start, title, twin } = model;
    const factories = startable(loadedOr(h.queries.factories, []));
    const factory = factoryAt(factories, model.factoryId);
    const arms = (loadedOr(h.queries.arms, null)?.arms ?? []).filter((arm) => arm.factory_id === factory?.id && arm.status === "active");
    const queues = loadedOr(h.queries.queues, []).filter(({ kind }) => kind === "intake");
    const fields = inputFieldsOf(factory, seen);
    const canStart = factory !== undefined && title.trim() !== "" && inputFrom(start, fields) !== undefined;
    const missing = start === null ? [] : [...(title.trim() === "" ? ["Title"] : []), ...missingIn(asSent(start), fields).map(fieldLabel)];

    const select = (label: string, value: string, options: Parameters<typeof nativeSelectOptions>[1], onChange: (event: { readonly value: string }) => typeof Message.Type, hint?: View.Input<typeof Message.Type>) =>
      LabelledField(h, { label, hint }, NativeSelect(h, { class: "w-full", value, onChange }).children(nativeSelectOptions(h, options)));

    /** What there is to say of what it is given, by where that comes from. */
    const aboutGiven = (() => {
      if (start === null) return "Looking up what the last run was given...";
      if (like?.given === "something") return `The last run, "${like.title}", was given this. Change what should be different.`;
      if (fields.length > 0) return "What you leave empty is up to the factory.";
      if (like?.given === "nothing") return "The last run was given nothing but its title.";
      return `${like === null ? "This factory has no run yet to copy from. " : ""}Write the values that its workflow reads, or leave this empty.`;
    })();

    const compareArms = h.a
      .attrs({ href: WorkbenchRoute.print(WorkbenchRoute.Bandits({ search: { factory: factory?.id } })), target: "_blank", rel: "noopener" })
      .class("text-foreground underline underline-offset-4 hover:no-underline")
      .children("Compare arms");

    return h.div.class("contents").children(
      FormDialog(
        h,
        {
          title: "Start a run",
          text: h.props.workspaceId === undefined ? "It starts as soon as a worker is free." : `It starts as soon as a worker is free, and belongs to the workspace ${h.props.workspaceId}.`,
          onClose: Message.Closed(),
          onSubmit: Message.Submitted(),
          send: isStarting ? "Starting..." : "Start the run",
          canSend: canStart,
          busy: isStarting,
          lacks: missing.length > 0 ? `Fill in ${fmtList(missing)}` : undefined,
          refusal:
            twin === null
              ? refusal
              : [
                  "There is a run with this title and input already, so none was started. ",
                  h.a.attr("href", runHref(twin)).class("font-medium underline underline-offset-4").on("click", plainClick(Message.OpenedTwin({ runId: twin })), { preventDefault: true }).children("Open it"),
                ],
        },
        h.div.class("space-y-5").children(
          select("Factory", factory?.id ?? "", factoryChoices(factories), ({ value }) => Message.PickedFactory({ value })),
          LabelledField(h, { label: "Title" }, Input(h, { props: { value: title }, onUpdate: ({ value }) => Message.TypedTitle({ value }) }).attr("placeholder", "What this run makes")),
          factory
            ? h.div
                .class("border-t border-border/60 pt-4")
                .children(StartValuesFields(h, { label: "What it is given", hint: aboutGiven, start, fields, onChange: (given) => Message.Gave({ start: given }) }))
            : null,
          (arms.length > 0 || queues.length > 1) &&
            h.div.class("grid gap-4 border-t border-border/60 pt-4 sm:grid-cols-2").children(
              arms.length > 0 &&
                select("Arm", armId, [{ value: "", label: "Let Factorify choose" }, ...arms.map(({ id, slug }) => ({ value: id, label: slug }))], ({ value }) => Message.PickedArm({ value }), [
                  "The settings it is made with. ",
                  compareArms,
                ]),
              queues.length > 1 &&
                select(
                  "Queue",
                  model.queueId || (like?.queueId ?? USUAL_QUEUE),
                  queues.map(({ id, status }) => ({ value: id, label: status === "active" ? id : `${id} (${status})` })),
                  ({ value }) => Message.PickedQueue({ value }),
                  "Where it waits for a worker",
                ),
            ),
        ),
      ),
    );
  },
});
