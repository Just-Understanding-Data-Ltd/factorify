/** What the forms of a schedule and of a webhook have in common: where the runs go that they start, their names, and what was changed. */
import { Equal, Struct } from "effect";
import type { FactoryRow } from "@wb/lib/types";

/** The queue and the arm of one for which nobody chose any. */
export const DEFAULT_QUEUE = "default";
export const ANY_ARM = "auto";

interface FactoryAndArm {
  readonly factoryId: string;
  readonly armId: string;
}

/** For another factory, which has other arms. `saved` is as it was when the form was opened. */
export const withFactory = <Draft extends FactoryAndArm>(draft: Draft, factoryId: string, saved: FactoryAndArm | null): Draft => ({
  ...draft,
  factoryId,
  armId: saved?.factoryId === factoryId ? saved.armId : ANY_ARM,
});

const alike = (name: string): string => name.trim().toLowerCase();
const isTaken = (name: string, taken: ReadonlyArray<string>): boolean => taken.some((other) => alike(other) === alike(name));

/** The name, or the first of "name 2", "name 3" and so on that no other has. */
export const freeName = (name: string, taken: ReadonlyArray<string>): string =>
  [name, ...taken.map((_, index) => `${name} ${index + 2}`)].find((free) => !isTaken(free, taken)) ?? name;

/** The fields that are not as they were. */
export const changesIn = <Fields extends object>(was: Fields, now: Fields): Partial<Pick<Fields, keyof Fields & string>> =>
  Struct.pick(now, Struct.keys(now).filter((key) => !Equal.equals(was[key], now[key])));

/** What a form is about: what it was given, what is filled in, and what is loaded. `all` is null until the others are. */
export const subjectOf = <Row extends { readonly id: string; readonly name: string }, Fields extends object, Answer>(opts: {
  readonly saved: Row | null;
  readonly draft: { readonly factoryId: string; readonly name: string | null };
  readonly factories: ReadonlyArray<FactoryRow> | null;
  readonly all: ReadonlyArray<Row> | null;
  readonly fieldsIn: (row: Row) => Fields;
  readonly read: (about: { readonly factory: FactoryRow | undefined; readonly suggestedName: string; readonly saved: Row | null }) => Answer;
}) => {
  const { saved, draft, factories, all, fieldsIn } = opts;
  const factory = draft.factoryId === "" ? factories?.[0] : factories?.find(({ id }) => id === draft.factoryId);
  const names = (all ?? []).filter(({ id }) => id !== saved?.id).map(({ name }) => name);
  const suggestedName = saved?.name ?? freeName(factory?.name ?? "", names);
  const name = draft.name ?? suggestedName;
  const now = all?.find(({ id }) => id === saved?.id);
  const deleted = saved !== null && all !== null && now === undefined;
  return {
    factory,
    factoryId: draft.factoryId || (factory?.id ?? ""),
    name,
    nameTaken: isTaken(name, names),
    answer: opts.read({ factory, suggestedName, saved: deleted ? null : saved }),
    deleted,
    changedSince: saved !== null && now !== undefined && Object.keys(changesIn(fieldsIn(saved), fieldsIn(now))).length > 0,
  };
};
