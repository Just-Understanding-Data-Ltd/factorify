/** What a workflow lets an arm vary, and what an arm says of it. */
import { Effect, Option, Record, Result, Schema } from "effect";
import { type AcceptedValue, acceptedBy, faultsOf, sayingMore } from "./accepted-value";
import type { ARM_WORDS } from "./factory-settings";
import { StepFailed } from "./failure";

type ArmWord = (typeof ARM_WORDS)[number];

/** The schema of one setting. An arm is kept as JSON, so that is what the schema reads. */
export type Setting = Schema.Top & { readonly Encoded: Schema.Json | undefined; readonly DecodingServices: never; readonly EncodingServices: never };

type SettingsByName = { readonly [name: string]: Setting };
/** Settings by their names. */
export type Settings = SettingsByName & { readonly [Word in ArmWord]?: `${Word} means something else in an arm: give this setting another name` };

const readObject = Schema.decodeUnknownOption(Schema.JsonObject);

/** What an arm that leaves a setting out could as well have written. None when it must set it, or when its default is only known as a run begins. */
const whenLeftOut = (name: string, setting: Setting): Option.Option<Schema.Json> => {
  const written = Option.liftThrowable(() => {
    const alone = Schema.toCodecJson(Schema.Struct({ [name]: setting }));
    return Option.flatMap(Schema.decodeUnknownOption(alone)({}), Schema.encodeOption(alone));
  })();
  return Option.flatten(written).pipe(Option.flatMap(readObject), Option.flatMap(Record.get(name)));
};

/** What an arm can set, said as data, with what each setting is when it is left out. */
export const acceptedSettings = (settings: SettingsByName): AcceptedValue | undefined => {
  const accepted = acceptedBy(Schema.Struct(settings));
  const defaults = Object.entries(settings).flatMap(([name, setting]) => Option.toArray(Option.map(whenLeftOut(name, setting), (value) => [name, { default: value }] as const)));
  return accepted && sayingMore(accepted, new Map(defaults));
};

/** The most characters of a value that a message repeats. */
const MAX_SHOWN = 80;

/** Why a setting of an arm is not what its schema says, if it is not. */
const misfitOf = (name: string, setting: Setting, arm: Schema.JsonObject): string | undefined => {
  const isFine = Result.isSuccess(Schema.decodeUnknownResult(Schema.toCodecJson(Schema.Struct({ [name]: setting })))(arm));
  if (isFine) return undefined;
  const given = arm[name];
  // By itself, so that a setting which is not there is said to be missing with what it may be.
  const read = Schema.decodeUnknownResult(Schema.toCodecJson(setting))(given);
  const shown = JSON.stringify(given ?? null);
  const what = given === undefined ? "is not set" : shown.length <= MAX_SHOWN ? `is ${shown}` : "does not fit";
  return `"${name}" ${what}${Result.isFailure(read) ? `. ${faultsOf(read.failure)}` : ""}`;
};

/** The settings of a run by their schemas, which fill in the defaults. An arm that does not fit is told apart by name, before anything is paid for. */
export const readSettings = <S extends SettingsByName>(
  settings: S,
  workflow: string,
  { arm, armId }: { readonly arm: Schema.JsonObject; readonly armId: string | undefined },
): Effect.Effect<Schema.Struct.Type<S>, StepFailed> =>
  Effect.mapError(Schema.decodeUnknownEffect(Schema.toCodecJson(Schema.Struct(settings)))(arm), () => {
    const misfits = Object.entries(settings).flatMap(([name, setting]) => misfitOf(name, setting, arm) ?? []);
    const which = armId === undefined ? "The run's arm" : armId === "default" ? "A run without an arm" : `The arm "${armId}"`;
    return new StepFailed({ step: "arm", signature: "arm_malformed", message: `${which} does not fit ${workflow}: ${misfits.join("; ")}` });
  });
