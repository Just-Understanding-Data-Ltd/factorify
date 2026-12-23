/** Making a schedule and changing one, in the order a person thinks: what runs, when, and the rest folded away. */
import { Schema, Struct } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { NeededValues, StartValuesFields } from "@wb/components/shared/start-values-fields";
import { Dialog, FormFooter } from "@wb/components/ui/dialog";
import { Fold } from "@wb/components/ui/fold";
import { Input } from "@wb/components/ui/input";
import { controlClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { BanditsQuery } from "@wb/features/bandits/queries";
import { actionsId } from "@wb/features/schedules/components/list-row";
import { ArmField, armName, FactoryField, QueueField } from "@wb/features/schedules/components/run-fields";
import { WhenFields } from "@wb/features/schedules/components/when-fields";
import { CreateScheduleCommand, IntakeQueuesQuery, SchedulesQuery, UpdateScheduleCommand } from "@wb/features/schedules/queries";
import { changesIn, freeName, isTaken, withFactory } from "@wb/features/schedules/run-target";
import { draftOf, fieldsIn, newDraft, OVERLAPS, readDraft, restInWords, type ScheduleDraft, ScheduleDraftSchema, whatBatchLacks } from "@wb/features/schedules/schedule-draft";
import { nextInWords, obstacleInWords, unmetNeeds } from "@wb/features/schedules/schedule-row-words";
import { ownZone } from "@wb/features/schedules/time-zones";
import { TimingChoiceSchema } from "@wb/features/schedules/timing-choice";
import { chosenFactory } from "@wb/lib/factory-choice";
import { FactoriesQuery } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import { startFieldsOf } from "@wb/lib/start-values";
import type { FactoryRow, WorkflowScheduleRow } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";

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
  const deleted = saved !== null && schedules !== undefined && now === undefined;
  return {
    factory,
    names,
    suggestedName,
    answer: readDraft(draft, { factory, suggestedName, saved: deleted ? null : saved }),
    deleted,
    changedSince: saved !== null && now !== undefined && Object.keys(changesIn(fieldsIn(saved), fieldsIn(now))).length > 0,
  };
};

/** Why its factory cannot read what a saved schedule starts its runs with, and whether that is put right in the part that is folded away: what is missing is asked for beside the factory. */
const misfitOf = (saved: WorkflowScheduleRow | null, factories: ReadonlyArray<FactoryRow>) => {
  if (saved?.obstacle?.kind !== "values") return undefined;
  const factory = factories.find(({ id }) => id === saved.factory_id);
  return { why: obstacleInWords(saved, factory) ?? saved.obstacle.message, inRest: unmetNeeds(saved, factory).length === 0 };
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
  model: Schema.Struct({
    draft: ScheduleDraftSchema,
    /** Null until somebody opens or closes it: until then it is open when what has to be put right is in it. */
    restOpen: Schema.NullOr(Schema.Boolean),
    busy: Schema.Boolean,
    /** Why it was not saved, until something is changed. */
    refusal: Schema.NullOr(Schema.String),
  }),
  message: Message,
  events: ScheduleFormEvents,
  queries: {
    schedules: { query: SchedulesQuery, args: () => ({}) },
    factories: { query: FactoriesQuery, args: () => ({}) },
    bandits: { query: BanditsQuery, args: () => ({}) },
    queues: { query: IntakeQueuesQuery, args: () => ({}) },
  },
}).make({
  init: ({ props: { saved, timing } }) => ({ draft: saved === null ? newDraft(timing, ownZone()) : draftOf(saved), restOpen: null, busy: false, refusal: null }),
  update: {
    Changed: ($, { change: changed }) => $.evolve({ draft: { ...$.model.draft, ...changed }, refusal: null }),
    PickedFactory: ($, { factoryId }) => $.evolve({ draft: withFactory($.model.draft, factoryId, $.props.saved && draftOf($.props.saved)), refusal: null }),
    ToggledRest: ($, { open }) => $.evolve({ restOpen: open }),
    Submitted: ($) => {
      const { saved } = $.props;
      const { answer, deleted } = subject({ saved, draft: $.model.draft }, { factories: lastLoaded($.queries.factories) ?? [], schedules: lastLoaded($.queries.schedules)?.schedules });
      if (!answer.ok || $.model.busy) return $;
      if (saved === null || deleted) {
        const as = saved === null ? {} : { status: saved.status, priority: saved.priority };
        return $.evolve({ busy: true, refusal: null }).run(
          CreateScheduleCommand.make({ ...answer.fields, ...as }).pipe(ends(({ schedule }) => Message.Saved({ schedule, created: true }))),
        );
      }
      const changes = changesIn(fieldsIn(saved), answer.fields);
      if (Object.keys(changes).length === 0) return $.emit(ScheduleFormEvents.Closed());
      return $.evolve({ busy: true, refusal: null }).run(
        UpdateScheduleCommand.make({ scheduleId: saved.id, ...changes }).pipe(ends(({ schedule }) => Message.Saved({ schedule, created: false }))),
      );
    },
    Saved: ($, { schedule, created }) => {
      const next = schedule.status === "paused" ? "It is off, so it starts nothing." : `It runs next ${nextInWords(schedule, $.props.now)}.`;
      return $.send(ToastProvider, toast.success({ id: "schedule-saved", title: `${created ? "Created" : "Saved"} "${schedule.name}"`, description: next })).emit(ScheduleFormEvents.Closed());
    },
    NotSaved: ($, { why }) => $.evolve({ busy: false, refusal: why }),
    // It stays until there is an answer, or nobody would hear that it was not saved.
    Closed: ($) => ($.model.busy ? $ : $.emit(ScheduleFormEvents.Closed())),
  },
  view: (h, { draft, restOpen: chosenOpen, busy, refusal }) => {
    const { saved, now } = h.props;
    const factories = lastLoaded(h.queries.factories);
    const { factory, names, suggestedName, answer, deleted, changedSince } = subject({ saved, draft }, { factories: factories ?? [], schedules: lastLoaded(h.queries.schedules)?.schedules });
    const factoryId = draft.factoryId || (factory?.id ?? "");
    const name = draft.name ?? suggestedName;
    const arms = lastLoaded(h.queries.bandits)?.arms ?? [];
    const fields = startFieldsOf(factory);
    const misfit = misfitOf(saved, factories ?? []);
    const restOpen = chosenOpen ?? misfit?.inRest ?? false;
    const notice = deleted
      ? "This schedule was deleted while the form was open. You can create it again from what is here."
      : changedSince
        ? "This schedule was changed while the form was open. What you leave alone here stays as it is there."
        : misfit && `${misfit.why}. It starts nothing until that is put right.`;
    // What is wrong is said at its field, and here when that cannot be seen.
    const lacks = factories === null ? "The factories are still loading" : answer.ok || answer.saidAt === "field" || (answer.saidAt === "fold" && restOpen) ? undefined : answer.message;

    return h.div.class("contents").children(
      Dialog(
        h,
        {
          title: saved === null ? "New schedule" : "Edit schedule",
          text: saved === null ? "It starts runs by itself at the times you choose." : "What you change counts from the next run on.",
          onClose: Message.Closed(),
          returnTo: saved === null ? undefined : actionsId(saved.id),
          onSubmit: Message.Submitted(),
          footer: FormFooter(h, {
            lacks,
            refusal: refusal && `It was not saved. ${refusal}`,
            onCancel: Message.Closed(),
            send: busy ? "Saving..." : deleted ? "Create it again" : saved === null ? "Create schedule" : "Save",
            canSend: factories !== null && answer.ok,
            busy,
          }),
        },
        h.div.class("space-y-5").children(
          notice === undefined ? null : h.p.class("rounded-lg bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-200").children(notice),
          h.div.class("grid gap-4 sm:grid-cols-2").children(
            FactoryField(h, { factories, factoryId, onPick: (picked) => Message.PickedFactory({ factoryId: picked }) }),
            LabelledField(
              h,
              { label: "Name", hint: isTaken(name, names) ? "Another schedule has this name too" : undefined },
              Input(h, { class: controlClass, props: { value: name }, onUpdate: ({ value }) => change({ name: value }) }),
            ),
          ),
          NeededValues(h, { start: draft.start, fields, onChange: (start) => change({ start }) }),
          WhenFields(h, { timing: draft.timing, timezone: draft.timezone, now, onTiming: (timing) => change({ timing }), onZone: ({ zone }) => change({ timezone: zone }) }),
          Fold(
            h,
            {
              label: "More options",
              summary: restInWords(draft, { armName: armName(arms, { factoryId, armId: draft.armId }), fields }),
              open: restOpen,
              onToggle: ({ open }) => Message.ToggledRest({ open }),
            },
            h.div.class("grid gap-4 sm:grid-cols-2").children(
              LabelledField(
                h,
                { label: "Runs each time", wrong: ((why) => why && sentence(why))(whatBatchLacks(draft.batchSize)) },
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
              QueueField(h, { queues: lastLoaded(h.queries.queues), queueId: draft.queueId, onPick: (queueId) => change({ queueId }) }),
              ArmField(h, { arms, factoryId, armId: draft.armId, onPick: (armId) => change({ armId }) }),
            ),
            StartValuesFields(h, {
              label: "Start values",
              hint: "What each run is given to begin with. What you leave empty is up to the factory.",
              start: draft.start,
              fields,
              neededApart: true,
              onChange: (start) => change({ start }),
            }),
          ),
        ),
      ),
    );
  },
});
