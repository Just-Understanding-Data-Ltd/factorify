/** A factory that people work with, for whoever does something to it by its id. */
import { isBuiltIn } from "@domains/factory-runs";
import { Effect } from "effect";
import { type ControlPlaneDeps, refuse } from "../platform/use-case";

/** Fails with not_found for one of Factorify's own, as for one that there is not. */
export const findFactory = (deps: Pick<ControlPlaneDeps, "factoryDefinitions">, factoryId: string) =>
  Effect.flatMap(deps.factoryDefinitions.find(factoryId), (factory) =>
    factory && !isBuiltIn(factoryId) ? Effect.succeed(factory) : refuse("not_found", `There is no factory "${factoryId}"`),
  );
