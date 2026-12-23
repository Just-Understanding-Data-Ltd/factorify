/** What a factory says and nothing uses, as the runs of its tests show: criteria that no judge scores, settings that no code reads. */
import { Schema, Struct } from "effect";
import { fieldsOf } from "./accepted-value";
import type { AnyFactory } from "./factory";
import { ARM_WORDS } from "./factory-settings";
import type { MemoryEntry } from "./memory-run";
import type { Shown } from "./runtime";
import type { AnyWorkflow } from "./workflow";

/** What the runs of one workflow showed, since the test file began. */
interface Seen {
  /** The settings that some run had, from its arm or by default. */
  readonly had: Set<string>;
  /** Those that the code read. */
  readonly read: Set<string>;
  /** The criteria that a judge gave a result for. None when it gave one score for the whole work. */
  readonly judged: Set<string>;
  /** Whether a judge gave any verdict. */
  hasVerdict: boolean;
}
const seenOf = new WeakMap<AnyWorkflow, Seen>();

const isArmWord = Schema.is(Schema.Literals(ARM_WORDS));
const hasCriteria = Schema.is(Schema.Struct({ criteria: Schema.Array(Schema.Struct({ id: Schema.String })) }));

/** How many settings of one arm can be watched: as many as there are getters below. */
const PLACES = 24;

/**
 * The same object, which says when one of these fields is read. A getter is written in a literal, so there is a fixed
 * number of them, and the places left over repeat the last field.
 */
const watched = <A extends object>(given: A, fields: ReadonlyArray<keyof A & string>, onRead: (field: string) => void): A => {
  const fieldAt = (place: number) => fields[Math.min(place, fields.length - 1)];
  const at = (place: number): string => fieldAt(place) ?? "";
  const look = (place: number) => {
    const field = fieldAt(place);
    if (field === undefined) return undefined;
    onRead(field);
    return given[field];
  };
  if (fields.length === 0) return given;
  return {
    ...given,
    get [at(0)]() { return look(0); }, get [at(1)]() { return look(1); }, get [at(2)]() { return look(2); },
    get [at(3)]() { return look(3); }, get [at(4)]() { return look(4); }, get [at(5)]() { return look(5); },
    get [at(6)]() { return look(6); }, get [at(7)]() { return look(7); }, get [at(8)]() { return look(8); },
    get [at(9)]() { return look(9); }, get [at(10)]() { return look(10); }, get [at(11)]() { return look(11); },
    get [at(12)]() { return look(12); }, get [at(13)]() { return look(13); }, get [at(14)]() { return look(14); },
    get [at(15)]() { return look(15); }, get [at(16)]() { return look(16); }, get [at(17)]() { return look(17); },
    get [at(18)]() { return look(18); }, get [at(19)]() { return look(19); }, get [at(20)]() { return look(20); },
    get [at(21)]() { return look(21); }, get [at(22)]() { return look(22); }, get [at(23)]() { return look(23); },
  };
};

/** Notes what the tests of a workflow use: the settings it is shown, and the verdicts in its journal. */
export const watch = (workflow: AnyWorkflow): { readonly shown: Shown; readonly journal: (entries: ReadonlyArray<Pick<MemoryEntry, "kind" | "outcome">>) => void } => {
  const seen = seenOf.get(workflow) ?? { had: new Set<string>(), read: new Set<string>(), judged: new Set<string>(), hasVerdict: false };
  seenOf.set(workflow, seen);
  return {
    shown: (settings) => {
      const names = Struct.keys(settings).filter((name) => !isArmWord(name));
      for (const name of names) seen.had.add(name);
      // Rather nothing about a setting than something untrue.
      for (const name of names.slice(PLACES)) seen.read.add(name);
      return watched(settings, names.slice(0, PLACES), (name) => seen.read.add(name));
    },
    journal: (entries) => {
      for (const { kind, outcome } of entries) {
        if (kind !== "eval" || !outcome?.ok) continue;
        seen.hasVerdict = true;
        if (hasCriteria(outcome.value)) for (const { id } of outcome.value.criteria) seen.judged.add(id);
      }
    },
  };
};

/** `"a"`, `"a" and "b"`, `"a", "b" and "c"`. */
const named = (names: ReadonlyArray<string>): string => {
  const quoted = names.map((name) => `"${name}"`);
  return [...(quoted.length > 1 ? [quoted.slice(0, -1).join(", ")] : []), ...quoted.slice(-1)].join(" and ");
};

const unjudged = ({ id, rubric }: AnyFactory, { judged, hasVerdict }: Seen): ReadonlyArray<string> => {
  const left = rubric.criteria.flatMap((criterion) => (judged.has(criterion.id) ? [] : [criterion.id]));
  if (left.length === 0) return [];
  const [criteria, them] = left.length === 1 ? ["criterion", "it"] : ["criteria", "them"];
  const what = `The rubric of "${id}" has the ${criteria} ${named(left)}`;
  return [
    hasVerdict
      ? `${what}, and no judge in these tests gave a result for ${them}. Judge by criterion, with by: "criterion", or leave ${them} out: a judge with one score for the whole work needs only the pass mark.`
      : `${what}, and no run of these tests got as far as a judge. Test one that does, or leave ${them} out.`,
  ];
};

const unread = ({ id, workflow, arms }: AnyFactory, { had, read }: Seen): ReadonlyArray<string> => {
  const setBy = new Map<string, ReadonlyArray<string>>();
  for (const { slug, config } of arms) {
    for (const name of Object.keys(config)) if (!isArmWord(name)) setBy.set(name, [...(setBy.get(name) ?? []), slug]);
  }
  const settings = workflow.schemas?.().settings;
  // One that no arm sets is there by its default, or not at all.
  for (const { name } of settings ? fieldsOf(settings) : []) if (!setBy.has(name) && had.has(name)) setBy.set(name, []);
  return [...setBy].flatMap(([name, slugs]) => {
    if (read.has(name)) return [];
    const [first = ""] = slugs;
    const what = slugs.length === 0 ? `The workflow of "${id}" has the setting "${name}"` : `The ${slugs.length === 1 ? "arm" : "arms"} ${named(slugs)} of "${id}" ${slugs.length === 1 ? "sets" : "set"} "${name}"`;
    return had.has(name)
      ? `${what}, and nothing in these tests read it. Read it in the workflow, test the branch that does, or take it out.`
      : `${what}, and no run of these tests had it. Test that arm: testFactory(factory, { arm: "${first}", ... }).`;
  });
};

/**
 * What a factory says and no test before this one had a use for: each criterion that no judge gave a result for, and each
 * setting that nothing read. Make it the last test of the file:
 *
 * ```ts
 * it("uses all that the factory says", () => expect(neverUsed(editorial)).toEqual([]));
 * ```
 *
 * One run cannot tell, because it may take a branch that needs less. So this goes by all of them together, those of
 * `testFactory` and of `testWorkflow`, and each line says what to do.
 */
export const neverUsed = (factory: AnyFactory): ReadonlyArray<string> => {
  const seen = seenOf.get(factory.workflow);
  if (seen === undefined) return [`No test has run "${factory.id}" yet. Put this check after those that call testFactory.`];
  return [...unjudged(factory, seen), ...unread(factory, seen)];
};
