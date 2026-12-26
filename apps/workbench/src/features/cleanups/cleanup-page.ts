/** How the disks of the machines are cleaned up: what each has free, what its last clean-ups came to, and the settings of [cleanup]. */
import { counted, gigabytes } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { PageHeader } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shared/query-view";
import { SettingsRow, SettingsSection } from "@wb/components/shared/settings-section";
import { Button, ButtonLink } from "@wb/components/ui/button";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { changesOf, CleanupDraftSchema, NO_DRAFT, NUMBERS, REMOVE_CHOICES, removeOf, shownOf, whyNotYet } from "@wb/features/cleanups/cleanup-form";
import { CleanupsQuery, SetCleanupSettingsCommand, StartCleanupCommand } from "@wb/features/cleanups/queries";
import { clock } from "@wb/lib/clock";
import { Busy, NullableString } from "@wb/lib/field-schemas";
import { fmtAgo, fmtDateTime, fmtList } from "@wb/lib/format";
import { refresh } from "@wb/lib/queries";
import { answeredBy, loadedOr } from "@wb/lib/results";
import { openRun, runHref } from "@wb/lib/routes";
import type { CleanupStanding } from "@wb/lib/types";

type Machine = CleanupStanding["machines"][number];
type Ended = NonNullable<Machine["lastDisk"]>;

const Message = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
  Typed: { key: Schema.String, value: Schema.String },
  PickedRemove: { value: Schema.String },
  SaveAsked: {},
  Saved: {},
  NotSaved: { why: Schema.String },
  PlanAsked: { host: Schema.String },
  Planned: { runId: Schema.String },
  NotPlanned: { host: Schema.String, why: Schema.String },
  Refreshed: {},
});

const COMMANDS = "pnpm factorify cp cleanups.putPath and cleanups.putWorktrees";
const NUMBER_CONTROL = "w-full @min-[32rem]/settings-row:w-32";

const gb = (value: number): string => `${Number(value.toFixed(1))} GB`;

const spaceOf = ({ freeGb, totalGb }: Machine): string =>
  freeGb === null ? "Its worker could not measure its disk." : `${gb(freeGb)} free${totalGb === null ? "" : ` of ${gb(totalGb)}`}.`;

const freedOf = ({ applied, plannedBytes, plannedCount, removedBytes, removedCount }: Ended): string =>
  applied ? `removed ${counted(removedCount, "place")} (${gigabytes(removedBytes)})` : `only planned: ${counted(plannedCount, "place")} (${gigabytes(plannedBytes)}) could go`;

/** What the last clean-up of the disk or the worktrees of a machine came to, and why it removed nothing when it did not. */
const lastOf = (what: string, last: Ended | null, now: number | null): ReadonlyArray<string> =>
  last === null
    ? [`No clean-up of ${what} has ended yet.`]
    : [`Its last clean-up of ${what} ended ${now === null ? `on ${fmtDateTime(last.at)}` : fmtAgo(last.at, now)}, and ${freedOf(last)}.`, ...(last.why === null ? [] : [last.why])];

const hostsOf = (hosts: ReadonlyArray<string>): string => (hosts.includes("*") ? "On every machine." : `On ${fmtList(hosts)}.`);

const days = (count: number): string => counted(count, "day");

export const CleanupPage = Html.component({
  name: "CleanupPage",
  props: Schema.Struct({}),
  model: Schema.Struct({
    /** The time that the last clean-ups are told by. Null until the clock has said it. */
    now: Schema.NullOr(Schema.Number),
    draft: CleanupDraftSchema,
    saving: Busy,
    /** Why the settings were not saved. */
    refusal: NullableString,
    /** The machine whose plan is being asked for. */
    planning: NullableString,
    /** Why a plan could not be asked for, and of which machine. */
    notPlanned: Schema.NullOr(Schema.Struct({ host: Schema.String, why: Schema.String })),
  }),
  message: Message,
  queries: {
    standing: { query: CleanupsQuery, args: () => ({}) },
  },
}).make({
  init: () => ({ now: null, draft: NO_DRAFT, saving: false, refusal: null, planning: null, notPlanned: null }),
  head: () => [Head.title("Disk clean-up · Factorify")],
  subscriptions: () => [clock("workbench/CleanupClock", "1 minute", (now) => Message.Ticked({ now }))],
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    Typed: ($, { key, value }) => $.evolve({ draft: (draft) => ({ ...draft, typed: { ...draft.typed, [key]: value } }), refusal: null }),
    PickedRemove: ($, { value }) => {
      const remove = removeOf(value);
      return remove === undefined ? $ : $.evolve({ draft: (draft) => ({ ...draft, remove }), refusal: null });
    },
    SaveAsked: ($) => {
      const standing = loadedOr($.queries.standing, null);
      const change = standing === null ? {} : changesOf($.model.draft, standing.settings);
      if (Object.keys(change).length === 0 || whyNotYet($.model.draft) !== undefined) return $;
      return $.evolve({ saving: true, refusal: null }).run(
        SetCleanupSettingsCommand.make(change).pipe(
          Command.afterRefetch("5 seconds"),
          answeredBy((why) => Message.NotSaved({ why }))(() => Message.Saved()),
        ),
      );
    },
    Saved: ($) =>
      $.evolve({ draft: NO_DRAFT, saving: false }).send(ToastProvider, toast.success({ id: "cleanup-settings", title: "Clean-up settings saved", description: "They count from the next clean-up on" })),
    NotSaved: ($, { why }) => $.evolve({ saving: false, refusal: `Not saved: ${why}` }),
    PlanAsked: ($, { host }) =>
      $.evolve({ planning: host, notPlanned: null }).run(
        StartCleanupCommand.make({ host, kind: "disk" }).pipe(answeredBy((why) => Message.NotPlanned({ host, why }))(({ runId }) => Message.Planned({ runId }))),
      ),
    Planned: ($, { runId }) => $.evolve({ planning: null }).run(openRun(runId)),
    NotPlanned: ($, notPlanned) => $.evolve({ planning: null, notPlanned }),
    Refreshed: ($) => $.run(refresh("cleanups")),
  },
  view: (h, model) => {
    const line = (text: string) => h.span.key(text).class("block").children(text);
    const alert = (text: string) => h.p.attr("role", "alert").class("text-xs leading-relaxed text-rose-400 [overflow-wrap:anywhere]").children(text);

    const machineRow = (machine: Machine) => {
      const { host, isLow, lastDisk, lastWorktrees, underWay } = machine;
      const isPlanning = model.planning === host;
      return SettingsRow(
        h,
        {
          title: [host, isLow ? h.span.class("rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-normal text-amber-300").children("Space is low") : null],
          text: [spaceOf(machine), ...lastOf("the disk", lastDisk, model.now), ...(lastWorktrees === null ? [] : lastOf("worktrees", lastWorktrees, model.now))].map(line),
          control: Button(h, {
            variant: "outline",
            size: "sm",
            props: { disabled: underWay !== null || isPlanning, focusableWhenDisabled: isPlanning },
            onPress: Message.PlanAsked({ host }),
          })
            .attr("aria-label", `Plan a clean-up of ${host}`)
            .children("Plan a clean-up"),
        },
        underWay === null
          ? null
          : h.p.class("flex flex-wrap items-center gap-2 text-xs text-muted-foreground").children(
              `A clean-up of its ${underWay.kind === "disk" ? "disk" : "worktrees"} is under way.`,
              ButtonLink(h, { href: runHref(underWay.runId), variant: "ghost", size: "xs" }).children("See it"),
            ),
        model.notPlanned?.host === host ? alert(model.notPlanned.why) : null,
      )
        .key(host)
        .attr("data-host", host);
    };

    const settingsSection = ({ settings }: CleanupStanding) => {
      const problem = whyNotYet(model.draft);
      const changes = Object.keys(changesOf(model.draft, settings)).length;
      return SettingsSection(
        h,
        { title: "Settings", text: "From config.toml, under [cleanup]. A change counts from the next clean-up on." },
        SettingsRow(h, {
          title: "When clean-ups remove",
          text: "Clean-ups that start by themselves remove what may go, or only say what they would remove. One that you start with apply removes unless it says never.",
          control: NativeSelect(h, { class: "w-full @min-[32rem]/settings-row:w-60", value: model.draft.remove ?? settings.remove, onChange: ({ value }) => Message.PickedRemove({ value }) })
            .attr("aria-label", "When clean-ups remove")
            .children(nativeSelectOptions(h, REMOVE_CHOICES)),
        }),
        ...NUMBERS.map(({ key, title, text }) =>
          SettingsRow(h, {
            title,
            text,
            control: Input(h, { class: NUMBER_CONTROL, props: { value: shownOf(model.draft, settings, key) }, onUpdate: ({ value }) => Message.Typed({ key, value }) }).attrs({
              "aria-label": title,
              inputmode: "decimal",
              autocomplete: "off",
            }),
          }).key(key),
        ),
        SettingsRow(
          h,
          {
            title: changes === 0 ? "Nothing changed" : `${counted(changes, "change")} to save`,
            control: Button(h, {
              size: "sm",
              props: { disabled: model.saving || changes === 0 || problem !== undefined, focusableWhenDisabled: model.saving },
              onPress: Message.SaveAsked(),
            }).children(model.saving ? "Saving..." : "Save"),
          },
          problem === undefined ? (model.refusal === null ? null : alert(model.refusal)) : alert(problem),
        ),
      );
    };

    const placesSection = ({ paths, worktrees }: CleanupStanding) =>
      SettingsSection(
        h,
        {
          title: "Folders and repositories",
          text: `Besides the folders of finished runs. Add or change them in config.toml, under [[cleanup_paths]] and [[cleanup_worktrees]], or with ${COMMANDS}.`,
        },
        paths.length === 0 && worktrees.length === 0
          ? SettingsRow(h, { title: "None yet", text: `None yet. Add them to config.toml, under [[cleanup_paths]] and [[cleanup_worktrees]], or with ${COMMANDS}.` })
          : null,
        ...paths.map(({ hosts, name, root, unchangedDays, unchangedDaysWhenLow }) =>
          SettingsRow(h, {
            title: name,
            text: [
              `What ${root} holds goes once nothing in it changed for ${days(unchangedDays)}${unchangedDaysWhenLow === null ? "" : `, or ${days(unchangedDaysWhenLow)} while space is low`}.`,
              hostsOf(hosts),
            ].join(" "),
          }).key(`path ${name}`),
        ),
        ...worktrees.map(({ hosts, repo, unchangedDays }) =>
          SettingsRow(h, {
            title: repo,
            text: `Its merged worktrees go once git agrees, when nothing in them changed for ${days(unchangedDays)}. ${hostsOf(hosts)}`,
          }).key(`repo ${repo}`),
        ),
      );

    return h.div.class("mx-auto max-w-4xl space-y-6").children(
      PageHeader(h, {
        title: "Disk clean-up",
        text: "Each machine with a worker removes what is safe to remove, and writes down what and why before it removes anything.",
        onRefresh: Message.Refreshed(),
      }),
      QueryView(h, h.queries.standing, {
        errorTitle: "The clean-ups can't be read",
        onRetry: Message.Refreshed(),
        render: (standing) =>
          h.div.class("space-y-6").children(
            SettingsSection(
              h,
              { title: "Machines", text: "Planning says what would go and why the rest stays, and removes nothing." },
              standing.machines.length === 0
                ? SettingsRow(h, { title: "No machine can be cleaned up yet", text: "A worker cleans up the machine it runs on once it is online and has this version." })
                : null,
              ...standing.machines.map(machineRow),
            ),
            settingsSection(standing),
            placesSection(standing),
          ),
      }),
    );
  },
});
