/** What the forms of a schedule and of a webhook have in common: where the runs go that they start, their names, and what was changed. */
import { Equal, Struct } from "effect";

/** The queue and the variant of one for which nobody chose any. */
export const DEFAULT_QUEUE = "default";
export const ANY_ARM = "auto";

interface FactoryAndArm {
  readonly factoryId: string;
  readonly armId: string;
}

/** For another factory, which has other variants. `saved` is as it was when the form was opened. */
export const withFactory = <Draft extends FactoryAndArm>(draft: Draft, factoryId: string, saved: FactoryAndArm | null): Draft => ({
  ...draft,
  factoryId,
  armId: saved?.factoryId === factoryId ? saved.armId : ANY_ARM,
});

const alike = (name: string): string => name.trim().toLowerCase();
export const isTaken = (name: string, taken: ReadonlyArray<string>): boolean => taken.some((other) => alike(other) === alike(name));

/** The name, or the first of "name 2", "name 3" and so on that no other has. */
export const freeName = (name: string, taken: ReadonlyArray<string>): string =>
  [name, ...taken.map((_, index) => `${name} ${index + 2}`)].find((free) => !isTaken(free, taken)) ?? name;

/** The fields that are not as they were. */
export const changesIn = <Fields extends object>(was: Fields, now: Fields): Partial<Pick<Fields, keyof Fields & string>> =>
  Struct.pick(now, Struct.keys(now).filter((key) => !Equal.equals(was[key], now[key])));
