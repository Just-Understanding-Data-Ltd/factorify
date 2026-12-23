/** Making a schedule and changing one, in the order a person thinks: what runs, when, and the rest folded away. */
import { Schema, Struct } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Button } from "@wb/components/ui/button";
import { Dialog } from "@wb/components/ui/dialog";
import { Fold } from "@wb/components/ui/fold";
import { Input } from "@wb/components/ui/input";
import { LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { BanditsQuery } from "@wb/features/bandits/queries";
import { actionsId } from "@wb/features/schedules/components/schedule-row";
import { StartValuesFields } from "@wb/features/schedules/components/start-values-fields";
import { controlClass, WhenFields } from "@wb/features/schedules/components/when-fields";
import { CreateScheduleCommand, IntakeQueuesQuery, SchedulesQuery, UpdateScheduleCommand } from "@wb/features/schedules/queries";
import {
  ANY_ARM,
  changesIn,
  DEFAULT_QUEUE,
  draftOf,
  fieldsIn,
  freeName,
  isTaken,
  newDraft,
  OVERLAPS,
  readDraft,
  restInWords,
  type ScheduleDraft,
  ScheduleDraftSchema,
  whatBatchLacks,
  withFactory,
} from "@wb/features/schedules/schedule-draft";
import { nextInWords } from "@wb/features/schedules/schedule-row-words";
import { ownZone } from "@wb/features/schedules/time-zones";
import { TimingChoiceSchema } from "@wb/features/schedules/timing-choice";
import { chosenFactory } from "@wb/lib/factory-choice";
import { capitalised } from "@wb/lib/format";
import { FactoriesQuery } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import { WorkbenchRoute } from "@wb/lib/routes";
import type { BanditArmRow, FactoryRow, WorkflowScheduleRow } from "@wb/lib/types";

const ScheduleSchema = cp.schedules.listSchedules.output.fields.schedules.value;

const Message = UiSchema.TaggedEnum({
  Changed: { change: Schema.Struct(Struct.map(ScheduleDraftSchema.fields, Schema.optionalKey)) },
  PickedFactory: { factoryId: Schema.String },
  ToggledRest: { open: Schema.Boolean },
  Submitted: {},
  Saved: { schedule: ScheduleSchema, created: Schema.Boolean },
  NotSaved: { why: Schema.String },
  Closed: {},
});
const change = (changed: Partial<ScheduleDraft>) => Message.Changed({ change: changed });
const ends = answeredBy((why) => Message.NotSaved({ why }));

export const ScheduleFormEvents = UiSchema.TaggedEnum({ Closed: {} });

const GONE = "(gone)";
type Choice = { readonly value: string; readonly label: string };
/** The choices, with the chosen one also when there is none of it any more. */
const withChosen = (choices: ReadonlyArray<Choice>, chosen: string): ReadonlyArray<Choice> =>
  choices.some(({ value }) => value === chosen) ? choices : [...choices, { value: chosen, label: `${chosen} ${GONE}` }];

const factoryOptions = (factories: ReadonlyArray<FactoryRow>): ReadonlyArray<Choice> =>
  factories.map(({ id, name }) => ({ value: id, label: factories.some((other) => other.id !== id && other.name === name) ? `${name} (${id})` : name }));

const queueOptions = (queues: ReadonlyArray<string>): ReadonlyArray<Choice> => [...new Set([DEFAULT_QUEUE, ...queues])].map((id) => ({ value: id, label: id }));

/** The variants that a schedule of this factory can stay with. A retired one is only shown to who has it. */
const armOptions = (arms: ReadonlyArray<BanditArmRow>, factoryId: string, chosen: string): ReadonlyArray<Choice> => [
  { value: ANY_ARM, label: "Let Factorify choose" },
  ...arms
    .filter(({ id, factory_id, status }) => factory_id === factoryId && (status !== "retired" || id === chosen))
    .map(({ id, slug, status }) => ({ value: id, label: status === "active" ? slug : `${slug} (${status})` })),
];

/** What the form is about, from what it was given, what is filled in and what is loaded. */
const subject = (
  { saved, draft }: { readonly saved: WorkflowScheduleRow | null; readonly draft: ScheduleDraft },
  loaded: { readonly factories: ReadonlyArray<FactoryRow>; readonly schedules: ReadonlyArray<WorkflowScheduleRow> | undefined },
) => {
  const { factories, schedules } = loaded;
  const factory = draft.factoryId === "" ? chosenFactory(undefined, factories) : factories.find(({ id }) => id === draft.factoryId);
  const names = (schedules ?? []).filter(({ id }) => id !== saved?.id).map(({ name }) => name);
  const suggestedName = saved?.name ?? freeName(factory?.name ?? "", names);
  const now = schedules?.find(({ id }) => id === saved?.id);
  return {
    factory,
    names,
    suggestedName,
    answer: readDraft(draft, { factory, suggestedName }),
    deleted: saved !== null && schedules !== undefined && now === undefined,
    changedSince: saved !== null && now !== undefined && Object.keys(changesIn(fieldsIn(saved), fieldsIn(now))).length > 0,
  };
};

export const ScheduleForm = Html.component({
  name: "ScheduleForm",
  props: Schema.Struct({
    now: Schema.Number,
    /** The schedule to change, as it was when the form was opened. Null for a new one. */
    saved: Schema.NullOr(ScheduleSchema),
    /** The times that a new one starts from. */
    timing: TimingChoiceSchema,
  }),
  model: Schema.Struct({ draft: ScheduleDraftSchema, restOpen: Schema.Boolean, busy: Schema.Boolean }),
  message: Message,
  events: ScheduleFormEvents,
  queries: {
    schedules: { query: SchedulesQuery, args: () => ({}) },
    factories: { query: FactoriesQuery, args: () => ({}) },
    bandits: { query: BanditsQuery, args: () => ({}) },
    queues: { query: IntakeQueuesQuery, args: () => ({}) },
  },
}).make({
  init: ({ props: { saved, timing } }) => ({ draft: saved === null ? newDraft(timing, ownZone()) : draftOf(saved), restOpen: false, busy: false }),
  update: {
    Changed: ($, { change: changed }) => $.evolve({ draft: { ...$.model.draft, ...changed } }),
    PickedFactory: ($, { factoryId }) => $.evolve({ draft: withFactory($.model.draft, factoryId, $.props.saved) }),
    ToggledRest: ($, { open }) => $.evolve({ restOpen: open }),
    Submitted: ($) => {
      const { saved } = $.props;
      const { answer, deleted } = subject({ saved, draft: $.model.draft }, { factories: lastLoaded($.queries.factories) ?? [], schedules: lastLoaded($.queries.schedules)?.schedules });
      if (!answer.ok || $.model.busy) return $;
      if (saved === null || deleted) {
        const as = saved === null ? {} : { status: saved.status, priority: saved.priority };
        return $.evolve({ busy: true }).run(
          CreateScheduleCommand.make({ ...answer.fields, ...as }).pipe(ends(({ schedule }) => Message.Saved({ schedule, created: true }))),
        );
      }
      const changes = changesIn(fieldsIn(saved), answer.fields);
      if (Object.keys(changes).length === 0) return $.emit(ScheduleFormEvents.Closed());
      return $.evolve({ busy: true }).run(
        UpdateScheduleCommand.make({ scheduleId: saved.id, ...changes }).pipe(ends(({ schedule }) => Message.Saved({ schedule, created: false }))),
      );
    },
    Saved: ($, { schedule, created }) => {
      const next = schedule.status === "paused" ? "It is off, so it starts nothing." : `It runs next ${nextInWords(schedule, $.props.now)}.`;
      return $.send(ToastProvider, toast.success({ id: "schedule-saved", title: `${created ? "Created" : "Saved"} "${schedule.name}"`, description: next })).emit(ScheduleFormEvents.Closed());
    },
    NotSaved: ($, { why }) => $.send(ToastProvider, toast.error({ id: "schedule-error", title: "The schedule was not saved", description: why })).evolve({ busy: false }),
    Closed: ($) => $.emit(ScheduleFormEvents.Closed()),
  },
  view: (h, { draft, restOpen, busy }) => {
    const { saved, now } = h.props;
    const factories = lastLoaded(h.queries.factories);
    const { factory, names, suggestedName, answer, deleted, changedSince } = subject({ saved, draft }, { factories: factories ?? [], schedules: lastLoaded(h.queries.schedules)?.schedules });
    const factoryId = draft.factoryId || (factory?.id ?? "");
    const name = draft.name ?? suggestedName;
    const variants = withChosen(armOptions(lastLoaded(h.queries.bandits)?.arms ?? [], factoryId, draft.armId), draft.armId);
    const notice = deleted
      ? "This schedule was deleted while the form was open. You can create it again from what is here."
      : changedSince
        ? "This schedule was changed while the form was open. What you leave alone here stays as it is there."
        : undefined;
    const ready = factories !== null && answer.ok;
    // What is wrong is said at its field, and here when that cannot be seen.
    const lacks = factories === null ? "The factories are still loading" : answer.ok || answer.about === "when" || (answer.about === "rest" && restOpen) ? undefined : answer.message;

    return h.div.class("contents").children(
      Dialog(
        h,
        {
          title: saved === null ? "New schedule" : "Edit schedule",
          text: saved === null ? "It starts runs by itself at the times you choose." : "What you change counts from the next run on.",
          onClose: Message.Closed(),
          returnTo: saved === null ? undefined : actionsId(saved.id),
          onSubmit: Message.Submitted(),
          footer: [
            lacks === undefined ? null : h.p.class("mr-auto min-w-0 flex-1 basis-52 text-xs text-muted-foreground").children(lacks),
            Button(h, { variant: "outline", class: "max-sm:h-9" }).on("click", () => Message.Closed()).children("Cancel"),
            Button(h, { class: "max-sm:h-9", props: { disabled: busy || !ready, type: "submit" } }).children(
              deleted ? "Create it again" : saved === null ? "Create schedule" : "Save",
            ),
          ],
        },
        h.div.class("space-y-5").children(
          notice === undefined ? null : h.p.class("rounded-lg bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-200").children(notice),
          h.div.class("grid gap-4 sm:grid-cols-2").children(
            LabelledField(
              h,
              { label: "Factory" },
              NativeSelect(h, { class: `w-full ${controlClass}`, value: factoryId, onChange: ({ value }) => Message.PickedFactory({ factoryId: value }) }).children(
                nativeSelectOptions(h, factories === null || factoryId === "" ? [] : withChosen(factoryOptions(factories), factoryId)),
              ),
            ),
            LabelledField(
              h,
              { label: "Name", hint: isTaken(name, names) ? "Another schedule has this name too" : undefined },
              Input(h, { class: controlClass, props: { value: name }, onUpdate: ({ value }) => change({ name: value }) }),
            ),
          ),
          WhenFields(h, { timing: draft.timing, timezone: draft.timezone, now, onTiming: (timing) => change({ timing }), onZone: ({ zone }) => change({ timezone: zone }) }),
          Fold(
            h,
            {
              label: "More options",
              summary: restInWords(draft, draft.armId === ANY_ARM ? undefined : variants.find(({ value }) => value === draft.armId)?.label),
              open: restOpen,
              onToggle: ({ open }) => Message.ToggledRest({ open }),
            },
            h.div.class("grid gap-4 sm:grid-cols-2").children(
              LabelledField(
                h,
                { label: "Runs each time", wrong: ((why) => why && capitalised(why))(whatBatchLacks(draft.batchSize)) },
                Input(h, { class: controlClass, props: { value: draft.batchSize }, onUpdate: ({ value }) => change({ batchSize: value }) }).attr("inputmode", "numeric"),
              ),
              LabelledField(
                h,
                { label: "If the last run is still going" },
                NativeSelect(h, {
                  class: `w-full ${controlClass}`,
                  value: draft.overlapPolicy,
                  onChange: ({ value }) => change({ overlapPolicy: OVERLAPS.find((overlap) => overlap.value === value)?.value ?? "skip" }),
                }).children(nativeSelectOptions(h, OVERLAPS)),
              ),
              LabelledField(
                h,
                { label: "Queue", hint: "Where its runs wait for a worker" },
                NativeSelect(h, { class: `w-full ${controlClass}`, value: draft.queueId, onChange: ({ value }) => change({ queueId: value }) }).children(
                  nativeSelectOptions(h, withChosen(queueOptions(lastLoaded(h.queries.queues) ?? [draft.queueId]), draft.queueId)),
                ),
              ),
              LabelledField(
                h,
                {
                  label: "Variant",
                  hint: [
                    "The settings its runs are made with. ",
                    h.a
                      .attrs({ href: WorkbenchRoute.print(WorkbenchRoute.Bandits({ search: { factory: factoryId } })), target: "_blank", rel: "noopener" })
                      .class("text-foreground underline underline-offset-4 hover:no-underline")
                      .children("Compare or make variants"),
                  ],
                },
                NativeSelect(h, { class: `w-full ${controlClass}`, value: draft.armId, onChange: ({ value }) => change({ armId: value }) }).children(nativeSelectOptions(h, variants)),
              ),
            ),
            StartValuesFields(h, { start: draft.start, fields: factory?.payloadFields ?? [], onChange: (start) => change({ start }) }),
          ),
        ),
      ),
    );
  },
});
