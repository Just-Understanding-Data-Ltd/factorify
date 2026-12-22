/** What a test has the fake agent of fake-talk.ts do. Node loads this for each fake, so it takes no more of Effect than Schema. */
import * as Schema from "effect/Schema";

const TalkPlan = Schema.Struct({
  /** The lines it prints for each command, by the command's `type`. */
  answers: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** How it dies: at once, or after what it prints for a command. */
  dies: Schema.optionalKey(Schema.Struct({ after: Schema.String, exitCode: Schema.Number, stderr: Schema.String })),
  /** Starts a helper with the prompt, and stays even when its input is closed. */
  stays: Schema.optionalKey(Schema.Boolean),
});
export type TalkPlan = typeof TalkPlan.Type;
export const decodePlan = Schema.decodeSync(Schema.fromJsonString(TalkPlan));

export const decodeCommand = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ type: Schema.String })));
