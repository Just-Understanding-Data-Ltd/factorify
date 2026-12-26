/**
 * Starting a clean-up of a machine: a run of one of Factorify's own factories, with the rules of config.toml that hold
 * for that machine. One clean-up at a time works on a machine, of either kind. Whether it may remove what it plans is
 * the setting `remove`; a rule that no clean-up of the machine has passed with yet is only planned when nobody asked.
 */
import { DISK_CLEANUP_FACTORY_ID, type CleanupFactory, fingerprintsSeen, openCleanup, sha256Hex, WORKTREE_CLEANUP_FACTORY_ID } from "@domains/factory-runs";
import { CLEANUP_QUEUE_ID, cleanupPlugin, type CleanupTrigger, type DiskCleanupInput, machineCapability, type WorktreeCleanupInput } from "@factorify/cleanup";
import { EVERY_HOST, type FactorifyConfig } from "@factorify/config";
import { inTransaction } from "@factorify/runtime";
import { Effect } from "effect";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { announceBuiltInRun, type BuiltIn, insertBuiltInRun } from "../built-in-run";

/** How many clean-ups go at once, all machines together: each machine has one at a time anyway. */
const CLEANUPS_AT_ONCE = 8;

export const DISK_CLEANUPS: BuiltIn = { plugin: cleanupPlugin, factoryId: DISK_CLEANUP_FACTORY_ID, queueId: CLEANUP_QUEUE_ID, maxConcurrency: CLEANUPS_AT_ONCE, prefix: "run_disk" };
export const WORKTREE_CLEANUPS: BuiltIn = { plugin: cleanupPlugin, factoryId: WORKTREE_CLEANUP_FACTORY_ID, queueId: CLEANUP_QUEUE_ID, maxConcurrency: CLEANUPS_AT_ONCE, prefix: "run_worktrees" };

export type CleanupKind = "disk" | "worktrees";
export const FACTORY_OF: Readonly<Record<CleanupKind, CleanupFactory>> = { disk: DISK_CLEANUP_FACTORY_ID, worktrees: WORKTREE_CLEANUP_FACTORY_ID };

export const START_DEPS = ["db", "configStore", "instrumentation", "bus"] as const;
type StartDeps = Pick<ControlPlaneDeps, (typeof START_DEPS)[number]>;

/** Whether a rule of config.toml holds for this machine. */
export const holdsFor = (hosts: ReadonlyArray<string>, host: string): boolean => hosts.includes(EVERY_HOST) || hosts.includes(host);

/** What a rule says, as a short hash: a rule that is changed is a new one. */
const fingerprintOf = (rule: object): string => sha256Hex(JSON.stringify(rule)).slice(0, 16);

/** Whether a clean-up may remove what it plans: always, only when a person asks for that, or never. */
export const mayRemove = (config: FactorifyConfig, trigger: CleanupTrigger): boolean => {
  const { remove } = config.cleanup;
  return remove === "always" || (remove === "when_asked" && trigger === "asked");
};

export interface Start {
  readonly host: string;
  readonly trigger: CleanupTrigger;
  /** Whether it is to remove what it plans, as far as `remove` lets it. */
  readonly apply: boolean;
  /** The how-manyth clean-up in a row because space is low. */
  readonly pass: number;
}

/** What a clean-up of a machine's disk is given. */
export const diskInputOf = (config: FactorifyConfig, seen: ReadonlySet<string>, { host, trigger, apply, pass }: Start): DiskCleanupInput => {
  const { cleanup, cleanupPaths } = config;
  const runFolders = { unchangedDays: cleanup.runFoldersUnchangedDays, unchangedDaysWhenLow: cleanup.runFoldersUnchangedDaysWhenLow };
  return {
    host,
    trigger,
    apply: apply && mayRemove(config, trigger),
    pass,
    space: { minFreeGb: cleanup.minFreeGb, minFreePct: cleanup.minFreePct, targetFreeGb: cleanup.targetFreeGb, targetFreePct: cleanup.targetFreePct },
    runFolders: { ...runFolders, fingerprint: fingerprintOf({ runFolders }) },
    paths: cleanupPaths
      .filter(({ hosts }) => holdsFor(hosts, host))
      .map(({ hosts: _hosts, ...rule }) => {
        const fingerprint = fingerprintOf(rule);
        return { ...rule, fingerprint, firstLook: trigger !== "asked" && !seen.has(fingerprint) };
      }),
    planMinutes: cleanup.planMinutes,
    entriesPerPlace: cleanup.entriesPerPlace,
  };
};

/** What a clean-up of a machine's worktrees is given. */
export const worktreeInputOf = (config: FactorifyConfig, seen: ReadonlySet<string>, { host, trigger, apply }: Start): WorktreeCleanupInput => ({
  host,
  trigger,
  apply: apply && mayRemove(config, trigger),
  repos: config.cleanupWorktrees
    .filter(({ hosts }) => holdsFor(hosts, host))
    .map(({ hosts: _hosts, ...rule }) => {
      const fingerprint = fingerprintOf(rule);
      return { ...rule, fingerprint, firstLook: trigger !== "asked" && !seen.has(fingerprint) };
    }),
  planMinutes: config.cleanup.planMinutes,
});

/** The fingerprints of the rules that config.toml has for a clean-up of this kind of a machine now. */
export const standingRules = (config: FactorifyConfig, kind: CleanupKind, start: Start): ReadonlyArray<string> => {
  if (kind === "worktrees") return worktreeInputOf(config, new Set(), start).repos.map(({ fingerprint }) => fingerprint);
  const { runFolders, paths } = diskInputOf(config, new Set(), start);
  return [runFolders.fingerprint, ...paths.map(({ fingerprint }) => fingerprint)];
};

/** Queue a clean-up of a machine, unless one is under way there. */
export const startCleanup = (deps: StartDeps, kind: CleanupKind, start: Start & { readonly actor: string; readonly now: Date }) =>
  Effect.gen(function* () {
    const { host, actor, now } = start;
    const config = deps.configStore.getConfig();
    const builtIn = kind === "disk" ? DISK_CLEANUPS : WORKTREE_CLEANUPS;
    const made = yield* inTransaction(deps.db.orm, (tx) => {
      const underWay = openCleanup(tx, host);
      if (underWay) return { underWay };
      const seen = fingerprintsSeen(tx, { factoryId: FACTORY_OF[kind], host, field: kind === "disk" ? "paths" : "repos" });
      const input = kind === "disk" ? diskInputOf(config, seen, start) : worktreeInputOf(config, seen, start);
      const title = kind === "disk" ? `Clean up the disk of ${host}` : `Clean up the worktrees of ${host}`;
      return { apply: input.apply, ...insertBuiltInRun(deps.db, builtIn, { title, input, requiredCapabilities: [machineCapability(host)], now }) };
    });
    if ("underWay" in made) return made;
    yield* announceBuiltInRun(deps, builtIn, { runId: made.runId, runConfigSha256: made.runConfigSha256, actor, targetFactoryId: builtIn.factoryId });
    return { runId: made.runId, apply: made.apply };
  });
