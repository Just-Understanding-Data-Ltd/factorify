/**
 * What a supervisor is started with, what it is told and what it answers, without the workflow, for whoever starts one
 * or shows it. Each start is a run of one hidden factory, and is called a launch; each time it looks is a step of it.
 */
import { SupervisorSchema } from "@factorify/sdk/factory-settings";
import { Schema } from "effect";

/** The factory whose runs are the launches, and the queue they wait in, apart from everybody else's work. */
export const SUPERVISOR_FACTORY_ID = "factorify-supervisor";
export const SUPERVISOR_QUEUE_ID = "factorify-supervisor";

/** What a worker offers that has a factory's code and can load a change to it. */
export const codeCapability = (factoryId: string): string => `code:${factoryId}`;

/** The id of the worker that this one starts beside itself when agents look after its factories. It changes the code of both. */
export const supervisorIdOf = (workerId: string): string => `${workerId}-supervisor`;

/** How many changes one launch may load when the settings do not say. */
export const DEFAULT_TRIES = 3;

/** How many characters a person can tell it at a time. */
export const MOST_TOLD = 4000;

/** The names of a launch's steps: "look-1", "look-2". */
export const LOOK = "look-";

export const LaunchInput = Schema.Struct({
  /** The factory it looks after. */
  factoryId: Schema.NonEmptyString,
  factoryName: Schema.String,
  /** As it was set when it was started. */
  supervisor: SupervisorSchema,
  /** The launch whose conversation goes on in this one. Absent while no agent has said anything. */
  goesOnFrom: Schema.optionalKey(Schema.NonEmptyString),
  /** How the launch before this one ended, when it did not end by itself. */
  cutShort: Schema.optionalKey(Schema.Struct({ by: Schema.Literals(["person", "failure"]), at: Schema.String, why: Schema.String })),
});
export type LaunchInput = typeof LaunchInput.Type;

/** A run that came to its end or to its review since the last look. */
const Made = Schema.Struct({
  run: Schema.String,
  title: Schema.String,
  /** Such as "passed", "failed" or "waits for a person". */
  status: Schema.String,
  at: Schema.String,
  score: Schema.optionalKey(Schema.Finite),
  /** What its judge found, or what it failed with; the beginning of it when that is long. */
  said: Schema.optionalKey(Schema.String),
});

/** What a person said of a run since the last look. */
const Remark = Schema.Struct({
  run: Schema.String,
  title: Schema.String,
  at: Schema.String,
  verdict: Schema.String,
  note: Schema.String,
});

/** What is new of a factory since the last look that came to its end, and how it stands. */
export const News = Schema.Struct({
  since: Schema.String,
  /** The next news begin here. */
  until: Schema.String,
  /** The times that a person asked it to look, the first first, with what they wrote to it. */
  asked: Schema.Array(Schema.Struct({ at: Schema.String, message: Schema.optionalKey(Schema.String) })),
  /** What came of its last looks, the newest first. */
  before: Schema.Array(Schema.Struct({ at: Schema.String, found: Schema.String })),
  /** The newest first. `madeInAll` says how many there were when that is more. */
  made: Schema.Array(Made),
  madeInAll: Schema.Int,
  remarks: Schema.Array(Remark),
  underWay: Schema.Array(Schema.Struct({ run: Schema.String, title: Schema.String, step: Schema.String, since: Schema.String })),
  queued: Schema.Int,
  waitForAPerson: Schema.Int,
  /** Present while the factory is stopped. */
  stopped: Schema.optionalKey(
    Schema.Struct({
      by: Schema.Literals(["person", "you"]),
      reason: Schema.String,
      at: Schema.String,
      /** What was changed in the code since it was stopped. */
      changed: Schema.optionalKey(Schema.String),
      /** The run that is made again to see whether a change holds, and how that stands. */
      madeAgain: Schema.optionalKey(
        Schema.Struct({
          run: Schema.String,
          status: Schema.String,
          /** Why no worker has taken it up yet. */
          waitsBecause: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});
export type News = typeof News.Type;

/** What the agent answers a look with. */
export const LookAnswer = Schema.Struct({
  found: Schema.NonEmptyString.annotate({ description: "What you looked at, what you found and what you did about it: one to three plain sentences for the person" }),
  again_in_minutes: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 1440 })))).annotate({
    description: "Only when you wait for something, such as a run that is made again: in how many minutes to go on. Leave it out when you are done",
  }),
});

/** What is kept of a look, as the value of its step. */
export const Look = Schema.Struct({ until: Schema.String, found: Schema.String, againInMinutes: Schema.optionalKey(Schema.Int) });
export type Look = typeof Look.Type;

/** What a launch ends with. */
export const Launched = Schema.Struct({ looks: Schema.Int, found: Schema.String });
