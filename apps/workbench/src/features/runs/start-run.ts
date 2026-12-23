/** Starting a run by hand: of which factory, what it is called, what it is given and with which arm. */
import { Option, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Button } from "@wb/components/ui/button";
import { Field, SelectField } from "@wb/components/ui/form-field";
import { FormModal } from "@wb/components/ui/form-modal";
import { Input } from "@wb/components/ui/input";
import { Textarea } from "@wb/components/ui/textarea";
import { BanditsQuery } from "@wb/features/bandits/queries";
import { PushRunCommand, QueuesQuery } from "@wb/features/queues/queries";
import { ReviewQuery } from "@wb/features/review/queries";
import { RunsListQuery } from "@wb/features/runs/queries";
import { fieldName, fieldsOf, InputField, inputIn, inputOf, wrongWith } from "@wb/features/runs/run-input";
import { NullableString, optStr } from "@wb/lib/field-schemas";
import { FactoriesQuery } from "@wb/lib/queries";
import { answeredBy, loadedOr } from "@wb/lib/results";
import { openRun, plainClick, runHref } from "@wb/lib/routes";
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
  TurnedToJson: {},
  TurnedToFields: {},
  Submitted: {},
  Started: { answer: cp.queues.pushToQueue.output },
  NotStarted: { why: Schema.String },
  OpenedTwin: { runId: Schema.String },
  Closed: {},
});
const ends = answeredBy((why) => Message.NotStarted({ why }));

export const StartRunEvents = UiSchema.TaggedEnum({ Closed: {} });

const FORM = "start-run";
/** Where runs go while nothing says otherwise. */
const USUAL_QUEUE = "default";
const decodeInput = Schema.decodeUnknownOption(Schema.JsonObject);
const TitleField = Html.ref("TitleField", "input");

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
  init: ($) =>
    $.set({ factoryId: $.props.factoryId ?? "", title: "", armId: "", queueId: "", given: null, like: null, isStarting: false, refusal: null, twin: null }).run(
      HtmlCommand.focus(TitleField, () => Component.noop),
    ),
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
      TurnedToJson: () => (given?._tag === "Fields" ? $.evolve({ given: Given.Json({ text: JSON.stringify(inputOf(given.fields), null, 2) }) }) : asItWas),
      TurnedToFields: () => Option.match(inputFrom(given), { onNone: () => asItWas, onSome: (input) => $.evolve({ given: Given.Fields({ fields: fieldsOf(input) }) }) }),
      Submitted: () => {
        const factory = factoryAt(loadedOr($.queries.factories, []), $.model.factoryId);
        const input = Option.getOrNull(inputFrom(given));
        if (factory === undefined || input === null) return asItWas;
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

    const note = (words: string) => h.p.class("text-xs text-muted-foreground").children(words);

    const valueField = (field: InputField) => {
      const { key, kind, value } = field;
      const onUpdate = (typed: { readonly value: string }) => Message.TypedField({ key, value: typed.value });
      const label = fieldName(key);
      if (kind === "yes-no") {
        return SelectField(h, { label, value, onChange: onUpdate, options: [{ value: "true", label: "Yes" }, { value: "false", label: "No" }, { value: "", label: "Leave it out" }] }).key(key);
      }
      return Field(
        h,
        label,
        kind === "text" || kind === "json"
          ? Textarea(h, { class: cn("max-h-56 bg-zinc-900 text-xs md:text-xs", kind === "json" && "font-mono"), props: { value }, onUpdate })
          : Input(h, { class: "bg-zinc-900 md:text-xs", props: { value }, onUpdate }).attrs({ inputmode: kind === "number" ? "decimal" : undefined }),
        wrongWith(field),
      ).key(key);
    };

    /** What the run is given, under a heading with the other way to write it. */
    const givenPart = () => {
      if (given === null) return note("Looking up what the last run was given...");
      const heading = (turnTo: string, to: typeof Message.Type, disabled = false) =>
        h.div.class("flex items-center justify-between gap-2").children(
          h.span.class("text-[11px] font-medium text-muted-foreground").children("What it is given"),
          Button(h, { variant: "outline", size: "xs", props: { disabled } }).on("click", () => to).children(turnTo),
        );
      return Given.match(given, {
        Fields: ({ fields }) => [
          heading("Write it as JSON", Message.TurnedToJson()),
          fields.length === 0 ? note("Nothing but its title.") : like === null ? null : note(`The last run, "${like.title}", was given this. Change what should be different.`),
          ...fields.map(valueField),
        ],
        Json: ({ text }) => [
          heading("Back to fields", Message.TurnedToFields(), Option.isNone(input)),
          like === null ? note("This factory has no run yet to copy from. Write the values that its workflow reads, or leave this empty.") : null,
          Textarea(h, { class: "max-h-72 min-h-28 bg-zinc-900 font-mono text-xs md:text-xs", props: { value: text }, onUpdate: ({ value }) => Message.TypedJson({ value }) }).attrs({
            "aria-label": "What it is given, as JSON",
            "aria-invalid": Option.isNone(input) ? "true" : undefined,
            placeholder: '{ "topic": "..." }',
          }),
          Option.isNone(input) ? h.p.class("text-xs text-rose-400").children("Not a JSON object") : null,
        ],
      });
    };

    const outcome = () => {
      if (refusal === null && twin === null) return null;
      return h.p.attr("role", "alert").class("rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200").children(
        ...(twin === null
          ? [refusal]
          : [
              "There is a run with this title and input already, so none was started. ",
              h.a.attr("href", runHref(twin)).class("font-medium underline underline-offset-4").on("click", plainClick(Message.OpenedTwin({ runId: twin })), { preventDefault: true }).children("Open it"),
            ]),
      );
    };

    return h.div.children(
      FormModal(h, {
        open: true,
        title: "Start a run",
        maxWidthClass: "max-w-lg",
        onClose: Message.Closed(),
        body: h.form
          .attr("id", FORM)
          .class("space-y-4")
          .on("submit", () => (canStart ? Message.Submitted() : undefined))
          .children(
            SelectField(h, { label: "Factory", value: factory?.id ?? "", options: factories.map(({ id, name }) => ({ value: id, label: name })), onChange: ({ value }) => Message.PickedFactory({ value }) }),
            Field(
              h,
              "Title",
              Input(h, { class: "bg-zinc-900 md:text-xs", props: { value: title }, onUpdate: ({ value }) => Message.TypedTitle({ value }) })
                .ref(TitleField)
                .attr("placeholder", "What this run makes"),
            ),
            h.div.attrs({ role: "group", "aria-label": "What it is given" }).class("space-y-3 border-t border-border/60 pt-4").children(factory ? givenPart() : null),
            h.div.class("grid gap-4 border-t border-border/60 pt-4 sm:grid-cols-2").children(
              arms.length > 0 &&
                SelectField(h, {
                  label: "Arm",
                  value: armId,
                  options: [{ value: "", label: "Let Factorify choose" }, ...arms.map(({ id, slug }) => ({ value: id, label: slug }))],
                  onChange: ({ value }) => Message.PickedArm({ value }),
                }),
              queues.length > 1 &&
                SelectField(h, {
                  label: "Queue",
                  value: model.queueId || (like?.queueId ?? USUAL_QUEUE),
                  options: queues.map(({ id, status }) => ({ value: id, label: status === "active" ? id : `${id} (${status})` })),
                  onChange: ({ value }) => Message.PickedQueue({ value }),
                }),
            ),
            outcome(),
          ),
        footer: h.div.class("flex w-full items-center justify-end gap-2").children(
          Button(h, { variant: "ghost", size: "sm" }).on("click", () => Message.Closed()).children("Cancel"),
          Button(h, { size: "sm", props: { disabled: !canStart, type: "submit" } }).attr("form", FORM).children("Start the run"),
        ),
      }),
    );
  },
});
