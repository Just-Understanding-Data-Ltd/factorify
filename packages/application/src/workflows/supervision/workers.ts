/** The workers that have a factory's code, and so can look after it. */
import { workersOffering } from "@domains/hosts";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { workflowKey } from "@factorify/sdk/protocol";
import { supervise } from "@factorify/supervisor";
import { codeCapability } from "@factorify/supervisor/launch";

const LAUNCH_WORKFLOW = workflowKey(supervise(() => undefined));

/** Those that are online, by their ids. */
export const workersWithCode = (db: ControlPlaneSqlite, factoryId: string): ReadonlyArray<string> => workersOffering(db, { workflow: LAUNCH_WORKFLOW, capability: codeCapability(factoryId) });
