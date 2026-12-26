/**
 * The factories that are Factorify's own, whose runs are work it does for itself. Nobody pushes to them or reviews
 * what they make, so no ordinary list or figure has them in it.
 */
import { DISK_CLEANUP_FACTORY_ID, WORKTREE_CLEANUP_FACTORY_ID } from "@factorify/cleanup/plan";
import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import { SUPERVISOR_FACTORY_ID } from "@factorify/supervisor/launch";

export { DISK_CLEANUP_FACTORY_ID, PROPOSAL_FACTORY_ID, SUPERVISOR_FACTORY_ID, WORKTREE_CLEANUP_FACTORY_ID };

/** How the runs of each come about, for whoever tries to start one in another way. */
const STARTED_BY: ReadonlyMap<string, string> = new Map([
  [PROPOSAL_FACTORY_ID, "asking for a proposal"],
  [SUPERVISOR_FACTORY_ID, "asking the supervisor of a factory to look"],
  [DISK_CLEANUP_FACTORY_ID, "the clean-ups of machines, or cleanups.start"],
  [WORKTREE_CLEANUP_FACTORY_ID, "the clean-ups of machines, or cleanups.start"],
]);

export const BUILT_IN_FACTORIES: ReadonlyArray<string> = [...STARTED_BY.keys()];

export const isBuiltIn = (factoryId: string): boolean => STARTED_BY.has(factoryId);

/** Why nobody may start a run of one of ours, or undefined when it is a factory that people work with. */
export const builtInRefusal = (factoryId: string): string | undefined => {
  const by = STARTED_BY.get(factoryId);
  return by && `Runs of "${factoryId}" are started by ${by}`;
};
