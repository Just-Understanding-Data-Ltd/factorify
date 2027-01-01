/** The ways to write the parts of a random workflow: with the short forms of the SDK, and as Effect has them. */
import { Effect, Schema } from "effect";
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow";
import { Reviewed, RunAs } from "../../annotations";
import type { StepFailed } from "../../failure";
import { StepError } from "../../journal";
import type { ReviewValue } from "../../protocol";
import { inStep } from "../../runtime";
import { askJudge, judge, step, type StepHandler, Verdict } from "../../step";
import { humanReview, runChild, sleep, waitForSignal } from "../../wait";
import { workflow, type WorkflowServices } from "../../workflow";

/** What a step waits for itself. */
export type Inner = "clock" | "child" | "both";

/** What a step makes, and what it was given to make it from. */
const Made = Schema.Struct({ from: Schema.String, value: Schema.String });
type Made = typeof Made.Type;
type Handler = StepHandler<Made, StepError>;

export type Code<A = string> = Effect.Effect<A, StepFailed | StepError, WorkflowServices>;
/** The factory that a child run is made for. */
export const CHILD_FACTORY = "fac";

export interface Words {
  readonly step: (name: string, handler: Handler) => Code<Made>;
  /** One that pays a fee, waits, and then does its work. */
  readonly waiting: (name: string, inner: Inner, fee: StepHandler<void, StepError>, handler: Handler) => Code<Made>;
  readonly judge: (name: string, score: number, handler: Handler) => Code<Made>;
  readonly sleep: (name: string, ms: number) => Code<void>;
  readonly review: (name: string) => Code<ReviewValue>;
  readonly signal: (name: string) => Code;
  readonly child: (name: string, input: string) => Code;
  /** What a child run and a timer are called in the journal. */
  readonly childName: (name: string) => string;
  readonly timerName: (name: string) => string;
}

const verdictOn = (score: number, handler: Handler) => Effect.map(handler, ({ from, value }) => ({ score, problems: [from, value] }));
/** A verdict keeps its problems as the lines of a note. */
const inNote = ({ note }: { readonly note: string }): Made => {
  const [from = "", value = ""] = note.split("\n");
  return { from, value };
};

const Child = Workflow.make("child", {
  payload: { id: Schema.String, given: Schema.String },
  success: Schema.String,
  error: StepError,
  idempotencyKey: ({ id }) => id,
}).annotate(RunAs, { factoryId: CHILD_FACTORY });
const INNER = {
  clock: DurableClock.sleep({ name: "nap", duration: 1000 }),
  child: Effect.asVoid(Child.execute({ id: "inner", given: "" })),
};
const waitFor = (inner: Inner) => (inner === "both" ? Effect.all([INNER.clock, INNER.child], { concurrency: "unbounded", discard: true }) : INNER[inner]);
/** Only Effect has a way to write this. */
const waiting: Words["waiting"] = (name, inner, fee, handler) =>
  Activity.make({ name, success: Made, error: StepError, execute: Effect.andThen(inStep(fee), Effect.andThen(waitFor(inner), inStep(handler))) });

const child = workflow("child", { version: 1, input: Schema.String, output: Schema.String }, Effect.succeed);
const ofTheSdk: Words = {
  step: (name, handler) => step(name, { success: Made }, handler),
  waiting,
  judge: (name, score, handler) => Effect.map(judge(name, { handler: verdictOn(score, handler) }), inNote),
  sleep,
  review: humanReview,
  signal: (name) => waitForSignal(name, Schema.String),
  child: (name, input) => runChild(name, child, { factoryId: CHILD_FACTORY, title: name, input }),
  childName: (name) => name,
  timerName: (name) => name,
};

const ofEffect: Words = {
  step: (name, execute) => Activity.make({ name, success: Made, error: StepError, execute: inStep(execute) }),
  waiting,
  judge: (name, score, handler) => Effect.map(Activity.make({ name, success: Verdict, error: StepError, execute: inStep(askJudge({ handler: verdictOn(score, handler) })) }), inNote),
  // Of no time at all, it does nothing and leaves nothing: a race that it wins is won anew on every replay, and what it beat may have begun again.
  sleep: (name, ms) => DurableClock.sleep({ name, duration: Math.max(ms, 1) }),
  review: (name) => DurableDeferred.await(DurableDeferred.make(name, { success: Reviewed })),
  signal: (name) => DurableDeferred.await(DurableDeferred.make(name, { success: Schema.String })),
  child: (id, given) => Child.execute({ id, given }),
  childName: (name) => `child/${name}`,
  timerName: (name) => `DurableClock/${name}`,
};

/** Tried more often than any step fails that is ever to succeed. */
const again = (code: Code<Made>): Code<Made> => Activity.retry(code, { times: 4, while: ({ retryable }) => retryable === true });

/** By who tries a step again that fails for now: the platform, or the workflow's own code with `Activity.retry`. */
export const WORDS = {
  "the SDK": ofTheSdk,
  Effect: ofEffect,
  "Effect, with Activity.retry": { ...ofEffect, step: (name, execute) => again(ofEffect.step(name, execute)), waiting: (...asked) => again(waiting(...asked)), judge: (name, score, handler) => again(ofEffect.judge(name, score, handler)) },
} satisfies Record<string, Words>;
export type WrittenWith = keyof typeof WORDS;
