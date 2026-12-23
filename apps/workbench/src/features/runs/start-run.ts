/** Starting a run by hand: of which factory, what it is called, what it is given and with which arm. */
import { Option, Schema } from "effect";
import { UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Button } from "@wb/components/ui/button";
import { Dialog } from "@wb/components/ui/dialog";
import { Input } from "@wb/components/ui/input";
import { fieldHintClass, fieldLabelClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Textarea } from "@wb/components/ui/textarea";
import { Segmented } from "@wb/components/ui/toggle-group";
import { BanditsQuery } from "@wb/features/bandits/queries";
import { PushRunCommand, QueuesQuery } from "@wb/features/queues/queries";
import { ReviewQuery } from "@wb/features/review/queries";
import { RunsListQuery } from "@wb/features/runs/queries";
import { fieldName, fieldsOf, InputField, inputIn, inputOf, wrongWith } from "@wb/features/runs/run-input";
import { NullableString, optStr } from "@wb/lib/field-schemas";
import { FactoriesQuery } from "@wb/lib/queries";
import { answeredBy, loadedOr } from "@wb/lib/results";
import { openRun, plainClick, runHref, WorkbenchRoute } from "@wb/lib/routes";
import type { FactoryRow } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

/** What the run is given: in fields, or all of it as one text of JSON. */
const Given = UiSchema.TaggedEnum({
  Fields: { fields: Schema.Array(InputField) },
  Json: { text: Schema.String },
});
type Given = typeof Given.Type;

const Message = UiSchema.TaggedEnum({
  PickedFactory: { value: Schema.String },
  TypedTitle: { value: Schema.String },
  PickedArm: { value: Schema.String },
  PickedQueue: { value: Schema.String },
  /** What the last run was given is known, or will not be. */
  LookedUp: {},
  TypedField: { key: Schema.String, value: Schema.String },
  TypedJson: { value: Schema.String },
  /** To write what it is given the other way. */
  Turned: { to: Schema.Literals(["fields", "json"]) },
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
const factoryAt = (factories: ReadonlyArray<FactoryRow>, id: string) => startable(factories).find((factory) => factory.id === id) ?? startable(factories)[0];

/** The input as it stands, if it can be read. */
const inputFrom = (given: Given | null): Option.Option<Schema.JsonObject> => {
  if (given === null) return Option.none();
  return Given.match(given, {
    Fields: ({ fields }) => (fields.every((field) => wrongWith(field) === null) ? Option.some(inputOf(fields)) : Option.none()),
    Json: ({ text }) => inputIn(text),
  });
};

export const StartRun = Html.component({
  name: "StartRun",
  props: Schema.Struct({
    /** The factory that is chosen at first. */
    factoryId: optStr,
  }),
  model: Schema.Struct({
    factoryId: Schema.String,
    title: Schema.String,
    /** None lets Factorify choose. */
    armId: Schema.String,
    /** None is the queue its last run was in. */
    queueId: Schema.String,
    /** Null until it is known what the last run of the factory was given. */
    given: Schema.NullOr(Given),
    /** The run that the form was filled in from. */
    like: Schema.NullOr(Schema.Struct({ title: Schema.String, queueId: Schema.String })),
    isStarting: Schema.Boolean,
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
  init: ({ props }) => ({ factoryId: props.factoryId ?? "", title: "", armId: "", queueId: "", given: null, like: null, isStarting: false, refusal: null, twin: null }),
  update: ($, message) => {
    const { given, title } = $.model;
    const asItWas = $.evolve({});
    /** The form with something changed, about which nothing has been said yet. */
    const changed = (change: Partial<typeof $.model>) => $.evolve({ ...change, refusal: null, twin: null });
    return Message.match(message, {
      PickedFactory: ({ value }) => changed({ factoryId: value, armId: "", queueId: "", given: null, like: null }),
      TypedTitle: ({ value }) => changed({ title: value }),
      PickedArm: ({ value }) => changed({ armId: value }),
      PickedQueue: ({ value }) => changed({ queueId: value }),
      LookedUp: () => {
        const { last } = $.queries;
        const run = loadedOr(last, null)?.runs[0];
        // What is there already may be the reader's own words.
        if (given !== null || last._tag === "Initial" || (run !== undefined && $.queries.given._tag === "Initial")) return asItWas;
        const input = decodeInput(loadedOr($.queries.given, null)?.run.input);
        return $.evolve({
          like: run === undefined ? null : { title: run.title || run.id, queueId: run.queue_id },
          given: Option.match(input, { onNone: () => Given.Json({ text: "" }), onSome: (known) => Given.Fields({ fields: fieldsOf(known) }) }),
        });
      },
      TypedField: ({ key, value }) =>
        given?._tag === "Fields" ? changed({ given: Given.Fields({ fields: given.fields.map((field) => (field.key === key ? { ...field, value } : field)) }) }) : asItWas,
      TypedJson: ({ value }) => changed({ given: Given.Json({ text: value }) }),
      Turned: ({ to }) => {
        if (to === "json") return given?._tag === "Fields" ? $.evolve({ given: Given.Json({ text: JSON.stringify(inputOf(given.fields), null, 2) }) }) : asItWas;
        return Option.match(inputFrom(given), { onNone: () => asItWas, onSome: (input) => $.evolve({ given: Given.Fields({ fields: fieldsOf(input) }) }) });
      },
      Submitted: () => {
        const factory = factoryAt(loadedOr($.queries.factories, []), $.model.factoryId);
        const input = Option.getOrNull(inputFrom(given));
        if (factory === undefined || input === null || title.trim() === "" || $.model.isStarting) return asItWas;
        const { armId, like, queueId } = $.model;
        return changed({ isStarting: true }).run(
          PushRunCommand.make({
            queueId: queueId || (like?.queueId ?? USUAL_QUEUE),
            factoryId: factory.id,
            ...(armId ? { armId } : {}),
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
    const { armId, given, isStarting, like, refusal, title, twin } = model;
    const factories = startable(loadedOr(h.queries.factories, []));
    const factory = factoryAt(factories, model.factoryId);
    const arms = (loadedOr(h.queries.arms, null)?.arms ?? []).filter((arm) => arm.factory_id === factory?.id && arm.status === "active");
    const queues = loadedOr(h.queries.queues, []).filter(({ kind }) => kind === "intake");
    const input = inputFrom(given);
    const canStart = !isStarting && factory !== undefined && title.trim() !== "" && Option.isSome(input);

    const select = (label: string, value: string, options: Parameters<typeof nativeSelectOptions>[1], onChange: (event: { readonly value: string }) => typeof Message.Type, hint?: View.Input<typeof Message.Type>) =>
      LabelledField(h, { label, hint }, NativeSelect(h, { class: "w-full", value, onChange }).children(nativeSelectOptions(h, options)));

    const valueField = (field: InputField) => {
      const { key, kind, value } = field;
      const onUpdate = (typed: { readonly value: string }) => Message.TypedField({ key, value: typed.value });
      // Two values can have the same name in words, and one may be called as a field of the form itself.
      const about = { label: fieldName(key), key: `given ${key}`, wrong: wrongWith(field) ?? undefined };
      switch (kind) {
        case "yes-no":
          return LabelledField(
            h,
            about,
            NativeSelect(h, { class: "w-full", value, onChange: onUpdate }).children(
              nativeSelectOptions(h, [{ value: "true", label: "Yes" }, { value: "false", label: "No" }, { value: "", label: "Leave it out" }]),
            ),
          );
        case "text":
        case "json":
          return LabelledField(h, about, Textarea(h, { class: cn("max-h-56", kind === "json" && "font-mono"), props: { value }, onUpdate }));
        default:
          return LabelledField(h, about, Input(h, { props: { value }, onUpdate }).attr("inputmode", kind === "number" ? "decimal" : undefined));
      }
    };

    /** What there is to say of the fields or the JSON, by where they come from. */
    const aboutGiven = (() => {
      if (given === null) return "Looking up what the last run was given...";
      if (like === null) return "This factory has no run yet to copy from. Write the values that its workflow reads, or leave this empty.";
      return given._tag === "Fields" && given.fields.length === 0 ? "Nothing but its title." : `The last run, "${like.title}", was given this. Change what should be different.`;
    })();

    const givenPart = () =>
      h.div.attrs({ role: "group", "aria-label": "What it is given" }).class("space-y-4 border-t border-border/60 pt-4").children(
        h.div.class("flex flex-wrap items-end justify-between gap-x-4 gap-y-2").children(
          h.div.class("min-w-0 flex-1 basis-56 space-y-0.5").children(h.div.class(fieldLabelClass).children("What it is given"), h.p.class(fieldHintClass).children(aboutGiven)),
          given &&
            Segmented(h, {
              label: "How to write what it is given",
              value: given._tag === "Fields" ? "fields" : "json",
              options: [{ value: "fields", label: "Fields" }, { value: "json", label: "JSON" }],
              onPick: ({ value }) => Message.Turned({ to: value }),
            }),
        ),
        given?._tag === "Fields" ? given.fields.map(valueField) : null,
        given?._tag === "Json"
          ? LabelledField(
              h,
              {
                label: "What it is given, as JSON",
                hint: Option.isNone(input) ? "It shows as fields again once this is put right." : undefined,
                wrong: Option.isNone(input) ? 'This is not a JSON object, such as {"topic": "Tides"}' : undefined,
              },
              Textarea(h, { class: "max-h-72 min-h-28 font-mono", props: { value: given.text }, onUpdate: ({ value }) => Message.TypedJson({ value }) }).attr("spellcheck", "false"),
            )
          : null,
      );

    const outcome = () => {
      if (refusal === null && twin === null) return null;
      return h.p.attr("role", "alert").class("rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs leading-relaxed text-rose-200").children(
        ...(twin === null
          ? [refusal]
          : [
              "There is a run with this title and input already, so none was started. ",
              h.a.attr("href", runHref(twin)).class("font-medium underline underline-offset-4").on("click", plainClick(Message.OpenedTwin({ runId: twin })), { preventDefault: true }).children("Open it"),
            ]),
      );
    };

    const compareVariants = h.a
      .attrs({ href: WorkbenchRoute.print(WorkbenchRoute.Bandits({ search: { factory: factory?.id } })), target: "_blank", rel: "noopener" })
      .class("text-foreground underline underline-offset-4 hover:no-underline")
      .children("Compare variants");

    return h.div.class("contents").children(
      Dialog(
        h,
        {
          title: "Start a run",
          text: "It starts as soon as a worker is free.",
          onClose: Message.Closed(),
          onSubmit: Message.Submitted(),
          footer: [
            Button(h, { variant: "outline", class: "max-sm:h-9" }).on("click", () => Message.Closed()).children("Cancel"),
            Button(h, { class: "max-sm:h-9", props: { disabled: !canStart, type: "submit" } }).children("Start the run"),
          ],
        },
        h.div.class("space-y-5").children(
          select("Factory", factory?.id ?? "", factories.map(({ id, name }) => ({ value: id, label: name })), ({ value }) => Message.PickedFactory({ value })),
          LabelledField(h, { label: "Title" }, Input(h, { props: { value: title }, onUpdate: ({ value }) => Message.TypedTitle({ value }) }).attr("placeholder", "What this run makes")),
          factory ? givenPart() : null,
          (arms.length > 0 || queues.length > 1) &&
            h.div.class("grid gap-4 border-t border-border/60 pt-4 sm:grid-cols-2").children(
              arms.length > 0 &&
                select("Variant", armId, [{ value: "", label: "Let Factorify choose" }, ...arms.map(({ id, slug }) => ({ value: id, label: slug }))], ({ value }) => Message.PickedArm({ value }), [
                  "The settings it is made with. ",
                  compareVariants,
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
          outcome(),
        ),
      ),
    );
  },
});
