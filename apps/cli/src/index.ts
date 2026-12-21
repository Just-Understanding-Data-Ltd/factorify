import { NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";
import { CliLiveLayer, runCliMain } from "./cli";

// Keep vendor/runtime diagnostics off the machine-readable stdout channel.
console.log = <
  Values extends readonly (
    | string
    | number
    | boolean
    | object
    | null
    | undefined
  )[],
>(
  ...values: Values
) => console.error(...values);

runCliMain().pipe(
  Effect.provide(CliLiveLayer),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
