/** The agents of a factory, and who is to answer for each of them in a new run. */
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { AgentSchema, choose, type NamedAgent } from "@factorify/sdk/settings";
import { sql } from "drizzle-orm";
import { Option, Result, Schema } from "effect";
import type { PlannedAgent } from "./run-answers-schema";

const decodeAgents = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(AgentSchema)));
const decodeRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ agents_json: Schema.String })));

/** The agents a factory's row declares. */
export const declaredAgents = (agentsJson: string): ReadonlyArray<NamedAgent> => Option.getOrElse(decodeAgents(agentsJson), () => []);

/** The agents of the factory with this id. The domain of factories depends on this one, so its table is read here as SQL text. */
export const agentsOf = (db: ControlPlaneSqlite, factoryId: string): ReadonlyArray<NamedAgent> => {
  const [factory] = decodeRows(db.all(sql`SELECT agents_json FROM factories WHERE id = ${factoryId}`));
  return factory ? declaredAgents(factory.agents_json) : [];
};

/**
 * The models that a new run is set up with, for its manifest: of each agent that its factory names, or of the one without
 * a name that its arm sets. Undefined when neither says any, and for an arm that cannot be read, whose runs fail and say why.
 * A step may still ask somebody else, so who did answer is kept too (`answered_by_json`).
 */
export const plannedAgents = (config: Schema.JsonObject, agents: ReadonlyArray<NamedAgent>): ReadonlyArray<PlannedAgent> | undefined => {
  if (agents.length === 0 && config["provider"] === undefined && config["model"] === undefined) return undefined;
  const plans = (agents.length > 0 ? agents.map((agent) => ({ agent })) : [{}]).flatMap((whom) =>
    Result.match(choose(config, whom), {
      onFailure: () => [],
      onSuccess: ({ choice, fallbacks = [] }): ReadonlyArray<PlannedAgent> => [{ ...choice, ...(fallbacks.length === 0 ? {} : { fallbacks }) }],
    }),
  );
  return plans.length === 0 ? undefined : plans;
};
