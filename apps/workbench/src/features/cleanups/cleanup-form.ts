/** The settings of [cleanup] while a person changes them: what each is for, what was typed, and what Save sends. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Schema } from "effect";
import type { CleanupStanding } from "@wb/lib/types";

type Settings = CleanupStanding["settings"];
type Change = typeof cp.cleanups.setCleanupSettings.input.Type;
type CleanupNumber = Exclude<keyof Settings, "remove">;

const RemoveSchema = cp.cleanups.getCleanups.output.fields.settings.fields.remove;

/** What each choice of remove does, in the order of the list. */
export const REMOVE_CHOICES: ReadonlyArray<{ readonly value: Settings["remove"]; readonly label: string }> = [
  { value: "always", label: "Always: remove what may go" },
  { value: "when_asked", label: "Only when asked" },
  { value: "never", label: "Never: only plan" },
];

/** The numbers of [cleanup], each with what it is for, in the order of config.toml. */
export const NUMBERS: ReadonlyArray<{ readonly key: CleanupNumber; readonly title: string; readonly text: string }> = [
  { key: "everyHours", title: "Hours between clean-ups", text: "How often each machine is cleaned up, from 1 to 168. 0: only when asked, or when space is low." },
  {
    key: "minFreeGb",
    title: "Low space below, in GB",
    text: "Space is low with less free than this or the share below, whichever is smaller. Then a clean-up starts at once, and factorify diagnose warns. 0 never looks at free space.",
  },
  { key: "minFreePct", title: "Low space below, in percent", text: "From 1 to 90." },
  { key: "targetFreeGb", title: "Free up to, in GB", text: "A clean-up because of low space goes on until this or the share below is free, whichever is smaller, or until nothing more may go." },
  { key: "targetFreePct", title: "Free up to, in percent", text: "From 1 to 95." },
  {
    key: "runFoldersUnchangedDays",
    title: "Days before the folder of a run goes",
    text: "Once the run and the runs it started are over, and nothing in its folder changed for so long. From 1 to 365.",
  },
  { key: "runFoldersUnchangedDaysWhenLow", title: "Days while space is low", text: "Sooner while space is low, from 0.25 (6 hours)." },
  { key: "worktreesEveryHours", title: "Hours between clean-ups of worktrees", text: "From 1 to 720. 0: only when asked." },
  { key: "lowSpaceEveryMinutes", title: "Minutes between clean-ups while space is low", text: "From 10 to 1440." },
  { key: "lowSpacePasses", title: "Clean-ups in a row while space is low", text: "From 1 to 100. Then the next waits for the hours between clean-ups." },
  { key: "planMinutes", title: "Minutes to look", text: "How long a clean-up may look before it plans with what it saw, from 1 to 120." },
  { key: "entriesPerPlace", title: "Most entries in a place", text: "A place with more files and folders stays, as it cannot be checked to the end. From 1000 to 10000000." },
];

/** Only what was changed and is not saved yet: each number as it was typed, by its key. Everything else is as config.toml has it. */
export const CleanupDraftSchema = Schema.Struct({
  remove: Schema.optionalKey(RemoveSchema),
  typed: Schema.Record(Schema.String, Schema.String),
});
type CleanupDraft = typeof CleanupDraftSchema.Type;

export const NO_DRAFT: CleanupDraft = { typed: {} };

/** What a field shows: what was typed into it, or else what config.toml has. */
export const shownOf = (draft: CleanupDraft, settings: Settings, key: CleanupNumber): string => draft.typed[key] ?? String(settings[key]);

const numberIn = (typed: string): number | undefined => {
  const trimmed = typed.trim();
  const value = Number(trimmed);
  return trimmed !== "" && Number.isFinite(value) ? value : undefined;
};

/** Why the changes cannot be saved yet, or undefined when they can. config.toml's own ranges are checked by the control plane. */
export const whyNotYet = (draft: CleanupDraft): string | undefined => {
  const wrong = NUMBERS.find(({ key }) => {
    const typed = draft.typed[key];
    return typed !== undefined && numberIn(typed) === undefined;
  });
  return wrong === undefined ? undefined : `Give ${wrong.title.charAt(0).toLowerCase()}${wrong.title.slice(1)}, as a number.`;
};

/** What Save sends: what differs from config.toml. What is left out stays as it is. */
export const changesOf = (draft: CleanupDraft, settings: Settings): Change => {
  const change: { -readonly [Key in keyof Change]: Change[Key] } = {};
  if (draft.remove !== undefined && draft.remove !== settings.remove) change.remove = draft.remove;
  for (const { key } of NUMBERS) {
    const typed = draft.typed[key];
    const value = typed === undefined ? undefined : numberIn(typed);
    if (value !== undefined && value !== settings[key]) change[key] = value;
  }
  return change;
};

/** The choice of remove that a select reports, if it is one. */
export const removeOf = (value: string): Settings["remove"] | undefined => REMOVE_CHOICES.find((choice) => choice.value === value)?.value;
