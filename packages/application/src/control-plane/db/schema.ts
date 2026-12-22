/** Every table of the control plane's SQLite database that has a Drizzle definition, from the domains that own them. */
import { controlPlaneTables as agents } from "@factorify/agents/schema";
import { controlPlaneTables as annotations } from "@factorify/annotations/schema";
import { controlPlaneTables as audit } from "@factorify/audit/schema";
import { controlPlaneTables as auth } from "@factorify/auth/schema";
import { controlPlaneTables as factories } from "@factorify/factories/schema";
import { controlPlaneTables as factoryRuns } from "@factorify/factory-runs/schema";
import { controlPlaneTables as hosts } from "@factorify/hosts/schema";

export const controlPlaneSchema = { ...agents, ...annotations, ...audit, ...auth, ...factories, ...factoryRuns, ...hosts };
