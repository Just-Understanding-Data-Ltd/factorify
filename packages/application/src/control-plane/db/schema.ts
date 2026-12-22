/** Every table of the control plane's SQLite database that has a Drizzle definition, from the domains that own them. */
import { controlPlaneTables as agents } from "@tx-agent-kit/agents/schema";
import { controlPlaneTables as annotations } from "@tx-agent-kit/annotations/schema";
import { controlPlaneTables as audit } from "@tx-agent-kit/audit/schema";
import { controlPlaneTables as auth } from "@tx-agent-kit/auth/schema";
import { controlPlaneTables as factories } from "@tx-agent-kit/factories/schema";
import { controlPlaneTables as factoryRuns } from "@tx-agent-kit/factory-runs/schema";
import { controlPlaneTables as hosts } from "@tx-agent-kit/hosts/schema";

export const controlPlaneSchema = { ...agents, ...annotations, ...audit, ...auth, ...factories, ...factoryRuns, ...hosts };
