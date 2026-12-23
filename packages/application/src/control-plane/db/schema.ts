/** Every table of the control plane's SQLite database that has a Drizzle definition, from the domains that own them. */
import { controlPlaneTables as agents } from "@domains/agents/schema";
import { controlPlaneTables as annotations } from "@domains/annotations/schema";
import { controlPlaneTables as audit } from "@domains/audit/schema";
import { controlPlaneTables as auth } from "@domains/auth/schema";
import { controlPlaneTables as factories } from "@domains/factories/schema";
import { controlPlaneTables as factoryRuns } from "@domains/factory-runs/schema";
import { controlPlaneTables as hosts } from "@domains/hosts/schema";

export const controlPlaneSchema = { ...agents, ...annotations, ...audit, ...auth, ...factories, ...factoryRuns, ...hosts };
