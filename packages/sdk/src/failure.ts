/** How a failure is told: as a short signature to group by, and a message for a person. */
import { Cause, Option, Schema } from "effect";
import { StepError } from "./journal";
import type { EntryError } from "./protocol";

/** A step, or anything else with a name in the run, failed for good. The workflow fails with it unless it catches it. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  step: Schema.String,
  signature: Schema.String,
  message: Schema.String,
  /** Whether the step said that the same work may succeed later: `Activity.retry({ times: 3, while: ({ retryable }) => retryable === true })`. */
  retryable: Schema.optional(Schema.Boolean),
  /** What another worker must have to do the step. The engine sees to that, so the workflow is never given it. */
  needs: Schema.optional(Schema.Array(Schema.String)),
}) {}

/** What a step or a wait of this name failed with, as the code is told it. */
const saidOf = (name: string, { step = name, signature, message, retryable }: EntryError) => ({ step, signature, message, ...(retryable === undefined ? {} : { retryable }) });
/** What failed for good under this name in the run. */
export const failedAt = (step: string, { signature, message }: EntryError): StepFailed => new StepFailed({ step, signature, message });

/**
 * A failure that has a type of the author's own, as its schema writes it. What is told of it is for people; the code that
 * catches it is given the failure itself. Only the engine makes one.
 */
export class TypedFailure extends Schema.TaggedError<TypedFailure>()("TypedFailure", {
  signature: Schema.String,
  message: Schema.String,
  failure: Schema.Json,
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
const isStepError = Schema.is(StepError);
const isTyped = Schema.is(TypedFailure);

/** Whether a failure says of itself that the same work may succeed later. */
export const isRetryable = Schema.is(Schema.Struct({ retryable: Schema.Literal(true) }));
/** Whether a failure names what another worker must have to do the work. */
export const isNeedy = Schema.is(Schema.Struct({ needs: Schema.Array(Schema.String) }));

export const describeFailure = <E>(cause: Cause.Cause<E>): EntryError => {
  const reason = cause.reasons.find((each) => !Cause.isInterruptReason(each));
  if (reason === undefined) return { signature: "interrupted", message: "It was interrupted, and not by the engine" };
  const error = Cause.isFailReason(reason) ? reason.error : Cause.isDieReason(reason) ? reason.defect : undefined;
  if (isSigned(error)) {
    const step = isStepFailed(error) || isStepError(error) ? error.step : undefined;
    return {
      signature: error.signature,
      message: error.message.slice(0, MAX_MESSAGE_CHARS),
      ...(step === undefined ? {} : { step }),
      ...(isTyped(error) ? { failure: error.failure } : {}),
    };
  }
  const { name, message } = Cause.prettyErrors(Cause.fromReasons([reason]))[0] ?? { name: "Error", message: "" };
  return {
    signature: Cause.isDieReason(reason) ? "defect" : name === "Error" ? "failed" : name,
    message: (message || name).slice(0, MAX_MESSAGE_CHARS),
  };
};

const SaidSchema = Schema.Struct({ _tag: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String), step: Schema.optionalKey(Schema.String) });
type Said = typeof SaidSchema.Type;
const readSaid = Schema.decodeUnknownOption(SaidSchema);

/** A failure of the author's own type, given as its schema writes it: what is told of it, and itself when these words do not say it all. */
export const typedFailure = (written: Schema.Json): StepError | TypedFailure => {
  const { _tag = "failed", message, step }: Said = Option.getOrElse(readSaid(written), () => (typeof written === "string" ? { message: written } : {}));
  const said = isSigned(written) ? { signature: written.signature, message: written.message } : { signature: _tag, message: message || _tag };
  // These are told whole by their signature and message, as the failure of any step is.
  // Only these say to the platform what is to be done about it. Fields of the author's own mean what the author means by them.
  if (isSigned(written) && (_tag === "StepError" || _tag === "StepFailed")) {
    return new StepError({ ...said, ...(step === undefined ? {} : { step }), ...(isRetryable(written) ? { retryable: true } : {}), ...(isNeedy(written) ? { needs: written.needs } : {}) });
  }
  const size = JSON.stringify(written).length;
  // Cut short it could not be read again, and the workflow could not catch it.
  return size > MAX_MESSAGE_CHARS
    ? new StepError({
        signature: "value_too_large",
        message: `The typed failure is ${size} characters as JSON; at most ${MAX_MESSAGE_CHARS} are kept. Fail with less, and put large output in a file`,
      })
    : new TypedFailure({ ...said, failure: written });
};

/** The signature that typed failures were kept with before `failure` held them. Their JSON was the message. */
const FORMERLY_TYPED = "activity_failed";
const readFormer = Schema.decodeOption(Schema.fromJsonString(Schema.Json));

/**
 * What a kept failure is to the code that asked for it, as its schema writes it: the author's own failure, or a
 * `StepError` or `StepFailed` where that schema takes one. None when the schema foresees nothing like it, as for a worker that
 * was lost: that is a defect to the code.
 */
export const foreseen = (error: EntryError, name: string, schema: Schema.Constraint | undefined): Option.Option<Schema.Json> => {
  if (error.failure !== undefined) return Option.some(error.failure);
  if (error.signature === FORMERLY_TYPED) return readFormer(error.message);
  if (schema === undefined) return Option.none();
  const takes = Schema.is(schema);
  const said = saidOf(name, error);
  if (takes(new StepError(said))) return Option.some({ _tag: "StepError", ...said });
  return takes(new StepFailed(said)) ? Option.some({ _tag: "StepFailed", ...said }) : Option.none();
};
