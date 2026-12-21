/** Explicit UI resources. Internal tables and business actions are never exposed automatically. */
export interface CrudResource {
  name: string;
  label: string;
  scope: "organization" | "workspace";
  fields: readonly { name: string; type: "text" | "integer" | "boolean" }[];
  operations: Readonly<
    Record<"list" | "get" | "create" | "update" | "remove", string>
  >;
}
import { queuesResource } from "./operations/queues";
import { hostsResource } from "./operations/hosts";
import { factoriesResource } from "./operations/factories";
import { factory_runsResource } from "./operations/factory-runs";
import { rubricsResource } from "./operations/rubrics";
import { eval_resultsResource } from "./operations/eval-results";
import { annotationsResource } from "./operations/annotations";
import { bandit_armsResource } from "./operations/bandit-arms";
import { agentsResource } from "./operations/agents";
import { spendResource } from "./operations/spend";
// scaffold:resource-imports
export const resources: readonly CrudResource[] = [
  queuesResource,
  hostsResource,
  factoriesResource,
  factory_runsResource,
  rubricsResource,
  eval_resultsResource,
  annotationsResource,
  bandit_armsResource,
  agentsResource,
  spendResource,
  // scaffold:resources
];
