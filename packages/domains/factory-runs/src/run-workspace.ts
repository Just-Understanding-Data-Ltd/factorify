/**
 * The workspace that a run belongs to: a name that whoever starts the run gives, for a tenant, a team or a project.
 * It is kept with the run and never changes, a run that another run starts has that of its parent unless the start
 * names another (INV-DISPATCH-118), and a list that asks for one leaves out every run of another and of none
 * (INV-DISPATCH-119).
 */
import { eq, isNull, type SQL } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { WORKSPACE_ID_HAS, WorkspaceIdSchema } from "@factorify/sdk/protocol";
import { factoryRuns } from "./schema";

const isWorkspaceId = Schema.is(WorkspaceIdSchema);

/** Why this cannot name a workspace, or undefined when it can, or names none. */
export const workspaceRefusal = (workspaceId: string | null | undefined): string | undefined =>
  workspaceId === undefined || workspaceId === null || isWorkspaceId(workspaceId) ? undefined : `"${workspaceId}" cannot name a workspace: use ${WORKSPACE_ID_HAS}`;

/** That a run belongs to this workspace, or to none when it is null. */
export const inWorkspace = (workspaceId: string | null): SQL => (workspaceId === null ? isNull(factoryRuns.workspace_id) : eq(factoryRuns.workspace_id, workspaceId));

/** That a run is one of those asked for: of this workspace, or of any when none is named. */
export const askedWorkspace = (workspaceId: string | undefined): SQL | undefined => (workspaceId === undefined ? undefined : eq(factoryRuns.workspace_id, workspaceId));

/** The ids of the runs of a workspace, for a table whose rows name their run. */
export const runsOfWorkspace = (db: ControlPlaneSqlite, workspaceId: string) =>
  db.select({ id: factoryRuns.id }).from(factoryRuns).where(eq(factoryRuns.workspace_id, workspaceId));
