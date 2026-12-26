/** Who answers for each agent of a factory under one of its arms. */
import { Result, type Schema } from "effect";
import type { AgentChoice } from "@factorify/sdk/protocol";
import { choose, type NamedAgent } from "@factorify/sdk/settings";

/** As far as the arm's settings can be read. A factory that names no agents has one. */
export const whoAnswers = (config: Schema.JsonObject, agents: ReadonlyArray<NamedAgent>): ReadonlyArray<AgentChoice> =>
  (agents.length > 0 ? agents.map((agent) => ({ agent })) : [{}]).flatMap((whom) =>
    Result.match(choose(config, whom), { onFailure: () => [], onSuccess: ({ choice }) => [choice] }),
  );
