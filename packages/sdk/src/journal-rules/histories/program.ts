/** Random workflows, made from a seed: as data, so that a failure can be printed and made smaller, and as the code it stands for. */
import { Effect, Schema } from "effect";
import { Workflow } from "effect/workflow";
import type { StepFailed } from "../../failure";
import type { EntryError } from "../../protocol";
import { command, judge, step } from "../../step";
import type { StepHandler } from "../../step";
import type { StepError } from "../../journal";
import { humanReview, runChild, sleep, waitForSignal } from "../../wait";
import { type Workflow as Flow, workflow, type WorkflowServices } from "../../workflow";
import type { Dice } from "./dice";
import { digest } from "./dice";

/** How often a step fails before it succeeds. `always` fails for now each time, and `broken` for good at once. */
export type Fails = number | "always" | "broken";

export type Work =
  /** `paid` starts a job first and keeps a note of it, as `generate` does. */
  | { readonly kind: "step"; readonly id: string; readonly fails: Fails; readonly paid: boolean }
  | { readonly kind: "eval"; readonly id: string; readonly fails: Fails; readonly score: number };
export type Part =
  | Work
  | { readonly kind: "review" | "signal" | "child"; readonly id: string }
  | { readonly kind: "sleep"; readonly id: string; readonly ms: number }
  | { readonly kind: "sequence"; readonly parts: ReadonlyArray<Part> }
  | { readonly kind: "parallel"; readonly id: string; readonly limit: number | "unbounded"; readonly parts: ReadonlyArray<Part> }
  /** The value does not say who won, so that a crash may decide that without changing how the run ends. */
  | { readonly kind: "race"; readonly id: string; readonly parts: readonly [Part, Part] }
  | { readonly kind: "catch"; readonly id: string; readonly part: Part; readonly instead: Part }
  /** A step that another undoes when the workflow fails, once a signal has come if it `waits`. */
  | { readonly kind: "undo"; readonly step: Work; readonly waits: boolean }
  /** `part` once more than the step's value says, up to `most` times. */
  | { readonly kind: "loop"; readonly step: Work; readonly most: number; readonly part: Part };

/** Why every step that never succeeds fails, so that it does not matter which of several failed first. */
export const BROKEN: EntryError = { signature: "broken", message: "It is broken" };
export const undoName = (name: string) => `${name}-undo`;

// Making them.

const work = (dice: Dice, id: string, fails: Fails): Part =>
  dice.chance(0.15) ? { kind: "eval", id: `e${id}`, fails, score: dice.pick([10, 85, 100]) } : { kind: "step", id: `s${id}`, fails, paid: dice.chance(0.2) };

export const makeProgram = (dice: Dice): Part => {
  let ids = 0;
  const next = () => String((ids += 1));
  const tries = () => dice.pick([0, 0, 0, 1, 1, 2]);
  const wait = (): Part =>
    dice.pick([
      (): Part => ({ kind: "sleep", id: `t${next()}`, ms: dice.pick([0, 300, 60_000, 86_400_000]) }),
      (): Part => ({ kind: "review", id: `r${next()}` }),
      (): Part => ({ kind: "signal", id: `g${next()}` }),
      (): Part => ({ kind: "child", id: `c${next()}` }),
    ])();
  const leaf = (): Part => (dice.chance(0.5) ? work(dice, next(), tries()) : wait());
  const failing = (): Part => work(dice, next(), dice.pick(["broken", "always"]));
  const sequence = (most: number, depth: number, more: ReadonlyArray<Part> = []): Part => ({
    kind: "sequence",
    parts: [...Array.from({ length: 1 + dice.below(most) }, () => part(depth)), ...more],
  });
  // Most races are between work and a wait: the order in which two of those end is the hardest to keep.
  const race = (): Part => ({ kind: "race", id: `x${next()}`, parts: [sequence(2, 0), dice.chance(0.6) ? wait() : sequence(2, 0)] });
  const part = (depth: number): Part => {
    if (depth === 0 || dice.chance(0.55)) return leaf();
    return dice.pick([
      (): Part => ({
        kind: "parallel",
        id: `p${next()}`,
        limit: dice.pick<number | "unbounded">(["unbounded", 1, 2]),
        parts: Array.from({ length: 2 + dice.below(3) }, () => (dice.chance(0.3) ? sequence(2, 0) : part(depth - 1))),
      }),
      race,
      race,
      (): Part => ({
        kind: "catch",
        id: `f${next()}`,
        part: dice.chance(0.4)
          ? { kind: "parallel", id: `p${next()}`, limit: "unbounded", parts: [part(depth - 1), failing(), sequence(2, 0)] }
          : sequence(2, depth - 1, dice.chance(0.8) ? [failing()] : []),
        instead: leaf(),
      }),
      (): Part => ({ kind: "undo", step: { kind: "step", id: `s${next()}`, fails: tries(), paid: false }, waits: dice.chance(0.4) }),
      (): Part => ({ kind: "loop", step: { kind: "step", id: `s${next()}`, fails: tries(), paid: false }, most: 3, part: sequence(2, 0) }),
    ])();
  };
  const all = sequence(5, 2, dice.chance(0.2) ? [failing()] : []);
  return judgedAlike(all) ? all : lenient(all);
};

export const partsOf = (part: Part): ReadonlyArray<Part> => {
  switch (part.kind) {
    case "sequence":
    case "parallel":
    case "race":
      return part.parts;
    case "catch":
      return [part.part, part.instead];
    case "undo":
      return [part.step];
    case "loop":
      return [part.step, part.part];
    default:
      return [];
  }
};
export const everyPart = (part: Part): ReadonlyArray<Part> => [part, ...partsOf(part).flatMap(everyPart)];

/** Whether the last verdict is the same however the branches take turns: then a bad one may end the run. */
const judgedAlike = (program: Part): boolean =>
  !everyPart(program).some(
    (part) => (part.kind === "race" || part.kind === "parallel") && everyPart(part).some(({ kind }) => kind === "eval" || kind === "review"),
  );
const mapParts = (part: Part, to: (part: Part) => Part): Part => {
  const again = (each: Part) => mapParts(each, to);
  switch (part.kind) {
    case "sequence":
    case "parallel":
      return to({ ...part, parts: part.parts.map(again) });
    case "race":
      return to({ ...part, parts: [again(part.parts[0]), again(part.parts[1])] });
    case "catch":
      return to({ ...part, part: again(part.part), instead: again(part.instead) });
    case "loop":
      return to({ ...part, part: again(part.part) });
    default:
      return to(part);
  }
};
const lenient = (program: Part): Part => mapParts(program, (part) => (part.kind === "eval" ? { ...part, score: 100 } : part));

/** The same program with one thing less, in every way there is. */
export const smaller = (program: Part): ReadonlyArray<Part> => {
  const lists = everyPart(program).filter((part) => part.kind === "sequence" || part.kind === "parallel");
  const without = lists.flatMap((list) =>
    "parts" in list && list.parts.length > 1
      ? list.parts.map((gone) => mapParts(program, (part) => ("parts" in part && part.kind !== "race" && part.parts.includes(gone) ? { ...part, parts: part.parts.filter((each) => each !== gone) } : part)))
      : [],
  );
  const inner = everyPart(program).flatMap((outer) =>
    outer.kind === "sequence" || partsOf(outer).length === 0 ? [] : partsOf(outer).map((kept) => mapParts(program, (part) => (sameId(part, outer) ? kept : part))),
  );
  return [...without, ...inner];
};
const idOf = (part: Part): string | undefined => ("id" in part ? part.id : "step" in part ? `${part.kind}-${part.step.id}` : undefined);
const sameId = (a: Part, b: Part) => idOf(a) !== undefined && idOf(a) === idOf(b);

export const print = (part: Part, indent = ""): string => {
  const inside = () => partsOf(part).map((each) => `\n${print(each, `${indent}  `)}`).join("");
  switch (part.kind) {
    case "step":
    case "eval": {
      const fails = part.fails === 0 ? "" : typeof part.fails === "number" ? `, fails ${part.fails} times first` : part.fails === "always" ? ", fails for now each time" : ", fails for good";
      return `${indent}${part.kind} ${part.id}${part.kind === "eval" ? ` scores ${part.score}` : part.paid ? " with a paid job" : ""}${fails}`;
    }
    case "sleep":
      return `${indent}sleep ${part.id} ${part.ms} ms`;
    case "parallel":
      return `${indent}parallel ${part.id}, ${part.limit} at once${inside()}`;
    case "loop":
      return `${indent}loop up to ${part.most} times${inside()}`;
    case "sequence":
      return `${indent}sequence${inside()}`;
    case "undo":
      return `${indent}undo${part.waits ? " after a signal" : ""}${inside()}`;
    default:
      return `${indent}${part.kind} ${part.id}${inside()}`;
  }
};

// Carrying them out.

/** Where a thing stands: the branches of races it is in, as `<race>:<branch>`. */
export type Within = ReadonlyArray<string>;

/** What the test sees of the workflow while it runs. */
export interface Watch {
  /** What a step's handler does: it answers with the step's value, made from what it was given. */
  readonly work: (work: { readonly name: string; readonly fails: Fails; readonly given: string; readonly within: Within }) => StepHandler<string, StepError>;
  /** A step answered with a value that was made from `madeFrom`, and the workflow gave it `given`. */
  readonly answered: (name: string, given: string, madeFrom: string) => void;
  /** Something of a race is asked for. */
  readonly enters: (name: string, within: Within) => void;
  readonly decided: (race: string, winner: string) => void;
  /** From here on a failure of the workflow undoes the step. */
  readonly undoable: (name: string) => void;
}

const Made = Schema.Struct({ from: Schema.String, value: Schema.String });
export const signalValue = (name: string) => `sent-${name}`;
export const childValue = (name: string) => `child-${name}`;
const child = workflow("child", { version: 1, input: Schema.String, output: Schema.String }, Effect.succeed);
/** The factory that a child run is made for. */
export const CHILD_FACTORY = "fac";

type Code = Effect.Effect<string, StepFailed, WorkflowServices>;

/** Each part is given what the ones before it came to, and makes its own value from that: a wrong one shows at the end. */
export const flowOf = (ref: { readonly name: string; readonly version: number }, program: Part, watch: Watch): Flow<Schema.Json, string> => {
  const doWork = (part: Work, given: string, suffix: string, within: Within): Code => {
    const name = `${part.id}${suffix}`;
    watch.enters(name, within);
    const value = watch.work({ name, fails: part.fails, given, within });
    const handler = part.kind === "step" && part.paid ? Effect.andThen(command(["pay"]), value) : value;
    const made =
      part.kind === "step"
        ? step(name, { success: Made }, Effect.map(handler, (each) => ({ from: given, value: each })))
        : judge(name, { handler: Effect.map(handler, (each) => ({ score: part.score, problems: [given, each] })) }).pipe(
            Effect.map(({ note }) => {
              const [from = "", each = ""] = note.split("\n");
              return { from, value: each };
            }),
          );
    return Effect.map(made, (each) => {
      watch.answered(name, given, each.from);
      return each.value;
    });
  };
  const run = (part: Part, given: string, suffix: string, within: Within): Code =>
    Effect.suspend((): Code => {
      if ("id" in part) watch.enters(`${part.id}${suffix}`, within);
      switch (part.kind) {
        case "step":
        case "eval":
          return doWork(part, given, suffix, within);
        case "sleep":
          return Effect.as(sleep(`${part.id}${suffix}`, part.ms), given);
        case "review":
          return Effect.as(humanReview(`${part.id}${suffix}`), digest(part.id, given));
        case "signal":
          return Effect.map(waitForSignal(`${part.id}${suffix}`, Schema.String), (sent) => digest(sent, given));
        case "child":
          return Effect.map(runChild(`${part.id}${suffix}`, child, { factoryId: CHILD_FACTORY, title: part.id, input: given }), (made) => digest(made, given));
        case "sequence":
          return Effect.reduce(part.parts, () => given, (before, each) => run(each, before, suffix, within));
        case "parallel":
          return Effect.map(
            Effect.forEach(part.parts, (each) => run(each, given, suffix, within), { concurrency: part.limit }),
            (made) => digest(...made),
          );
        case "race": {
          const name = `${part.id}${suffix}`;
          const [one, other] = part.parts.map((each, branch) => Effect.as(run(each, given, suffix, [...within, `${name}:${branch}`]), String(branch)));
          return one && other
            ? Effect.map(Effect.raceFirst(one, other), (winner) => {
                watch.decided(name, winner);
                return digest(name, given);
              })
            : Effect.succeed(given);
        }
        case "catch":
          return run(part.part, given, suffix, within).pipe(Effect.catchTag("StepFailed", ({ message }) => run(part.instead, digest(message, given), suffix, within)));
        case "undo": {
          const name = `${part.step.id}${suffix}`;
          const undo = (made: string): Code => {
            const work = doWork({ kind: "step", id: undoName(name), fails: 0, paid: false }, made, "", within);
            return part.waits ? Effect.andThen(waitForSignal(`${undoName(name)}-now`, Schema.String), work) : work;
          };
          return run(part.step, given, suffix, within).pipe(
            Workflow.withCompensation((made) => Effect.ignore(undo(made))),
            Effect.tap(() => Effect.sync(() => watch.undoable(name))),
          );
        }
        case "loop":
          return Effect.gen(function* () {
            let made = yield* run(part.step, given, suffix, within);
            const times = 1 + (Number.parseInt(made, 36) % part.most);
            for (let time = 1; time <= times; time += 1) made = yield* run(part.part, made, `${suffix}.${time}`, within);
            return made;
          });
      }
    });
  return workflow(ref.name, { version: ref.version, input: Schema.Json, output: Schema.String }, () => run(program, "start", "", []));
};
