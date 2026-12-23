/** How a failure is told: as a short signature to group by, and a message for a person. */
import { Cause, Schema } from "effect";
import type { EntryError } from "./protocol";

/** A step, or anything else with a name in the run, failed for good. The workflow fails with it unless it catches it. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  step: Schema.String,
  signature: Schema.String,
  message: Schema.String,
}) {}

/** The workflow's own code is wrong, for example two steps share a name. The run ends with it, also when that code catches it. */
export class WorkflowMistake extends Schema.TaggedError<WorkflowMistake>()("WorkflowMistake", {
  signature: Schema.tag("workflow_mistake"),
  message: Schema.String,
}) {}

/** The workflow waits for something that will not come. Trying again would end the same way. */
export class WorkflowStuck extends Schema.TaggedError<WorkflowStuck>()("WorkflowStuck", {
  signature: Schema.tag("workflow_stuck"),
  message: Schema.String,
}) {}

/** The most characters of a failure that are kept. */
export const MAX_MESSAGE_CHARS = 10_000;
const isSigned = Schema.is(Schema.Struct({ signature: Schema.String, message: Schema.String }));
const isStepFailed = Schema.is(StepFailed);

export const describeFailure = <E>(cause: Cause.Cause<E>): EntryError => {
  const reason = cause.reasons.find((each) => !Cause.isInterruptReason(each));
  if (reason === undefined) return { signature: "interrupted", message: "It was interrupted, and not by the engine" };
  const error = Cause.isFailReason(reason) ? reason.error : Cause.isDieReason(reason) ? reason.defect : undefined;
  if (isSigned(error)) {
    return { signature: error.signature, message: error.message.slice(0, MAX_MESSAGE_CHARS), ...(isStepFailed(error) ? { step: error.step } : {}) };
  }
  const { name, message } = Cause.prettyErrors(Cause.fromReasons([reason]))[0] ?? { name: "Error", message: "" };
  return {
    signature: Cause.isDieReason(reason) ? "defect" : name === "Error" ? "failed" : name,
    message: (message || name).slice(0, MAX_MESSAGE_CHARS),
  };
};
