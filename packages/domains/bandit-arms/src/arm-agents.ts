/** The agents of a factory, and who answers for each of them under one of its arms. */
import { sql } from "drizzle-orm";
import { Option, Result, Schema } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import type { AgentChoice } from "@factorify/sdk/protocol";
import { AgentSchema, choose, type NamedAgent } from "@factorify/sdk/settings";

const decodeAgents = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(AgentSchema)));
const decodeRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ agents_json: Schema.String })));

/** The agents a factory's row declares. */
export const declaredAgents = (agentsJson: string): ReadonlyArray<NamedAgent> => Option.getOrElse(decodeAgents(agentsJson), () => []);

/** The agents of the factory with this id. The domain of factories depends on this one, so its table is read here as SQL text. */
export const agentsOf = (db: ControlPlaneSqlite, factoryId: string): ReadonlyArray<NamedAgent> => {
  const [factory] = decodeRows(db.all(sql`SELECT agents_json FROM factories WHERE id = ${factoryId}`));
  return factory ? declaredAgents(factory.agents_json) : [];
};

/** Who answers for each of them under an arm with these settings, as far as they can be read. A factory that names no agents has one. */
export const whoAnswers = (config: Schema.JsonObject, agents: ReadonlyArray<NamedAgent>): ReadonlyArray<AgentChoice> =>
  (agents.length > 0 ? agents.map((agent) => ({ agent })) : [{}]).flatMap((whom) =>
    Result.match(choose(config, whom), { onFailure: () => [], onSuccess: ({ choice }) => [choice] }),
  );
