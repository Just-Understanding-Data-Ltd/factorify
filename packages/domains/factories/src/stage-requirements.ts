/**
 * What a factory stage needs from the worker that runs it. A stage object in factories.stages_json
 * may declare `capabilities: string[]`; a stage that declares none (or an empty list) runs on any
 * worker, and a worker may run a stage only when it registered every capability the stage declares.
 */
import { Option, Schema } from "effect";

const decodeStages = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));
const decodeStage = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String, capabilities: Schema.optional(Schema.Array(Schema.String)) }),
);

/**
 * The capabilities the stage `stageId` declares in a factory's stages_json; none when it declares
 * none. A `stageId` that names none of the stages (a new run's placeholder stage, such as "queued")
 * starts the run from the beginning, where it may reach any stage: it needs every stage's
 * capabilities.
 */
export const stageCapabilities = (stagesJson: string, stageId: string): ReadonlyArray<string> => {
  const stages = Option.getOrElse(decodeStages(stagesJson), () => []).flatMap((stage) => {
    const decoded = decodeStage(stage);
    return Option.isSome(decoded) ? [decoded.value] : [];
  });
  const current = stages.find((stage) => stage.id === stageId);
  if (current !== undefined) return current.capabilities ?? [];
  return [...new Set(stages.flatMap((stage) => stage.capabilities ?? []))];
};

/** Whether a worker with these registered capabilities may run a stage that requires `required`. */
export const workerCanRunStage = (workerCapabilities: ReadonlyArray<string>, required: ReadonlyArray<string>): boolean =>
  required.every((capability) => workerCapabilities.includes(capability));
