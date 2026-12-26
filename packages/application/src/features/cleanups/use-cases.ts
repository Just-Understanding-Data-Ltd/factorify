/** The clean-ups of machines: their settings in config.toml, starting one, and what the worker that holds one asks. */
import {
  DISK_CLEANUP_FACTORY_ID,
  findCleanup,
  holdsRunLease,
  lastCleanupEnded,
  listSettledRuns,
  openCleanup,
  pendingCancelRequest,
  unknownRunIds,
  WORKTREE_CLEANUP_FACTORY_ID,
} from "@domains/factory-runs";
import {
  type CleanupPathConfig,
  cleanupPathWarnings,
  type CleanupSettings,
  cleanupSettingsWarnings,
  type CleanupWorktreesConfig,
  cleanupWorktreesWarnings,
  IGNORED_MAY_GO,
  MOST_CLEANUP_PATHS,
  MOST_CLEANUP_WORKTREES,
  putCleanupPathInConfigToml,
  putCleanupWorktreesInConfigToml,
  removeCleanupPathFromConfigToml,
  removeCleanupWorktreesFromConfigToml,
  setCleanupInConfigToml,
} from "@factorify/config";
import { isLow } from "@factorify/cleanup";
import { attempt, inTransaction } from "@factorify/runtime";
import { Effect } from "effect";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import { listed } from "../../platform/words";
import { cleanableMachines, diskOf, spaceOf } from "../../workflows/cleanups/sweep";
import { mayRemove, START_DEPS, standingRules, startCleanup as start } from "../../workflows/cleanups/start";
import * as contract from "./contract";

const SETTINGS_DEPS = ["configStore", "auditLog"] as const;
type SettingsDeps = Pick<ControlPlaneDeps, (typeof SETTINGS_DEPS)[number]>;

/** What config.toml would warn of, refused in the same words before anything is written. */
const refuseWarned = (warnings: ReadonlyArray<string>) =>
  warnings.length === 0 ? Effect.void : Effect.fail(refuse("bad_request", `config.toml would not take this as it is: ${warnings.join(" ")}`));

/** Write a change of the clean-ups to config.toml, and note who made it. */
const written = (deps: SettingsDeps, change: { readonly resourceId: string; readonly detail: Readonly<Record<string, string | number | boolean | null>> }, edit: (toml: string) => ReturnType<typeof setCleanupInConfigToml>) =>
  Effect.andThen(deps.configStore.changeCleanup(edit), deps.auditLog.record({ actor: "operator", action: "config.updated", resourceType: "config", resourceId: change.resourceId, detail: change.detail }));

export const getCleanups = useCase({
  ...contract.getCleanups,
  deps: ["db", "configStore"],
  run: (deps) =>
    attempt("read the clean-ups", () => {
      const config = deps.configStore.getConfig();
      const { orm } = deps.db;
      const last = (factoryId: typeof DISK_CLEANUP_FACTORY_ID | typeof WORKTREE_CLEANUP_FACTORY_ID, host: string) => lastCleanupEnded(orm, { factoryId, host }) ?? null;
      return {
        settings: config.cleanup,
        paths: config.cleanupPaths,
        worktrees: config.cleanupWorktrees,
        machines: cleanableMachines(deps.db).map((machine) => {
          const underWay = openCleanup(orm, machine.host);
          return {
            host: machine.host,
            freeGb: machine.freeGb,
            totalGb: machine.totalGb,
            isLow: isLow(diskOf(machine), spaceOf(config)),
            underWay: underWay ? { runId: underWay.id, kind: underWay.factoryId === DISK_CLEANUP_FACTORY_ID ? ("disk" as const) : ("worktrees" as const) } : null,
            lastDisk: last(DISK_CLEANUP_FACTORY_ID, machine.host),
            lastWorktrees: last(WORKTREE_CLEANUP_FACTORY_ID, machine.host),
          };
        }),
      };
    }),
});

export const startCleanup = useCase({
  ...contract.startCleanup,
  deps: START_DEPS,
  run: (deps, { host, kind, apply = false }) =>
    Effect.gen(function* () {
      if (apply && deps.configStore.getConfig().cleanup.remove === "never") {
        return yield* refuse("bad_request", 'remove = "never" under [cleanup], so no clean-up removes anything. Leave out apply to see what it would remove, or set remove with cleanups.setSettings');
      }
      const started = yield* start(deps, kind, { host, trigger: "asked", apply, pass: 1, actor: "operator", now: new Date() });
      if ("underWay" in started) return yield* refuse("conflict", `A clean-up of ${host} is under way: ${started.underWay.id}. Ask again once it has ended`);
      const isThere = cleanableMachines(deps.db).some((machine) => machine.host === host);
      return {
        runId: started.runId,
        host,
        kind,
        apply: started.apply,
        notice: isThere ? null : `No online worker is on "${host}" and can clean it up, so it waits until one is. Start one there with pnpm factorify worker start`,
      };
    }),
});

export const setCleanupSettings = useCase({
  ...contract.setCleanupSettings,
  deps: SETTINGS_DEPS,
  run: (deps, change) =>
    Effect.gen(function* () {
      const settings: CleanupSettings = { ...deps.configStore.getConfig().cleanup, ...change };
      yield* refuseWarned(cleanupSettingsWarnings(settings));
      yield* written(deps, { resourceId: "cleanup", detail: change }, (toml) => setCleanupInConfigToml(toml, change));
      return deps.configStore.getConfig().cleanup;
    }),
});

export const putCleanupPath = useCase({
  ...contract.putCleanupPath,
  deps: SETTINGS_DEPS,
  run: (deps, input) =>
    Effect.gen(function* () {
      const rule: CleanupPathConfig = {
        name: input.name,
        root: input.root,
        hosts: input.hosts,
        unitDepth: input.unitDepth ?? 1,
        names: input.names ?? ["*"],
        unchangedDays: input.unchangedDays,
        unchangedDaysWhenLow: input.unchangedDaysWhenLow ?? null,
        keepMarkers: input.keepMarkers ?? [],
      };
      const { cleanupPaths } = deps.configStore.getConfig();
      if (!cleanupPaths.some(({ name }) => name === rule.name) && cleanupPaths.length >= MOST_CLEANUP_PATHS) {
        return yield* refuse("bad_request", `config.toml has ${MOST_CLEANUP_PATHS} paths to clean up already, the most it takes. Take one out first`);
      }
      if (rule.hosts.length === 0) return yield* refuse("bad_request", 'hosts must name the machines it holds for, or ["*"] for every one');
      yield* refuseWarned(cleanupPathWarnings(rule));
      yield* written(deps, { resourceId: `cleanup_paths:${rule.name}`, detail: { root: rule.root, hosts: rule.hosts.join(", "), unchangedDays: rule.unchangedDays } }, (toml) => putCleanupPathInConfigToml(toml, rule));
      return deps.configStore.getConfig().cleanupPaths.find(({ name }) => name === rule.name) ?? rule;
    }),
});

export const removeCleanupPath = useCase({
  ...contract.removeCleanupPath,
  deps: SETTINGS_DEPS,
  run: (deps, { name }) =>
    Effect.gen(function* () {
      const names = deps.configStore.getConfig().cleanupPaths.map((rule) => rule.name);
      if (!names.includes(name)) return yield* refuse("not_found", `No path to clean up is called "${name}"${names.length > 0 ? `. There are ${listed(names.map((each) => `"${each}"`))}` : ""}`);
      yield* written(deps, { resourceId: `cleanup_paths:${name}`, detail: { removed: true } }, (toml) => removeCleanupPathFromConfigToml(toml, name));
      return { ok: true as const };
    }),
});

export const putCleanupWorktrees = useCase({
  ...contract.putCleanupWorktrees,
  deps: SETTINGS_DEPS,
  run: (deps, input) =>
    Effect.gen(function* () {
      const rule: CleanupWorktreesConfig = {
        repo: input.repo,
        hosts: input.hosts,
        remote: input.remote ?? "origin",
        defaultBranch: input.defaultBranch ?? "",
        mergedBy: input.mergedBy ?? ["tip", "content"],
        fetch: input.fetch ?? false,
        minAgeHours: input.minAgeHours ?? 24,
        unchangedDays: input.unchangedDays ?? 3,
        ignoredMayGo: input.ignoredMayGo ?? IGNORED_MAY_GO,
        inside: input.inside ?? [],
      };
      const { cleanupWorktrees } = deps.configStore.getConfig();
      if (!cleanupWorktrees.some(({ repo }) => repo === rule.repo) && cleanupWorktrees.length >= MOST_CLEANUP_WORKTREES) {
        return yield* refuse("bad_request", `config.toml has ${MOST_CLEANUP_WORKTREES} repositories to clean up already, the most it takes. Take one out first`);
      }
      if (rule.hosts.length === 0) return yield* refuse("bad_request", 'hosts must name the machines it holds for, or ["*"] for every one');
      yield* refuseWarned(cleanupWorktreesWarnings(rule));
      yield* written(deps, { resourceId: `cleanup_worktrees:${rule.repo}`, detail: { hosts: rule.hosts.join(", "), remote: rule.remote } }, (toml) => putCleanupWorktreesInConfigToml(toml, rule));
      return deps.configStore.getConfig().cleanupWorktrees.find(({ repo }) => repo === rule.repo) ?? rule;
    }),
});

export const removeCleanupWorktrees = useCase({
  ...contract.removeCleanupWorktrees,
  deps: SETTINGS_DEPS,
  run: (deps, { repo }) =>
    Effect.gen(function* () {
      if (!deps.configStore.getConfig().cleanupWorktrees.some((rule) => rule.repo === repo)) return yield* refuse("not_found", `No repository "${repo}" is cleaned up`);
      yield* written(deps, { resourceId: `cleanup_worktrees:${repo}`, detail: { removed: true } }, (toml) => removeCleanupWorktreesFromConfigToml(toml, repo));
      return { ok: true as const };
    }),
});

/** The clean-up that this worker holds, while no person has stopped it. */
const heldCleanup = (db: ControlPlaneDeps["db"], { workerId, runId, attempt: number }: { readonly workerId: string; readonly runId: string; readonly attempt: number }) =>
  inTransaction(
    db.orm,
    (tx) => {
      const cleanup = findCleanup(tx, runId);
      if (cleanup === undefined) return { refused: refuse("not_found", `Run "${runId}" is no clean-up`) };
      if (!holdsRunLease(tx, { runId, workerId, attempt: number, at: new Date().toISOString() })) return { refused: refuse("conflict", `Worker "${workerId}" does not hold an active lease on run "${runId}"`) };
      return pendingCancelRequest(tx, runId) ? { refused: refuse("conflict", "A person has stopped this clean-up. Remove nothing more") } : { cleanup };
    },
    "deferred",
  ).pipe(Effect.flatMap((held) => ("refused" in held ? Effect.fail(held.refused) : Effect.succeed(held.cleanup))));

export const checkRuns = useCase({
  ...contract.checkRuns,
  deps: ["db"],
  run: (deps, { runIds, ...held }) =>
    Effect.gen(function* () {
      const { orm } = deps.db;
      yield* heldCleanup(deps.db, held);
      const settled = (yield* listSettledRuns(orm, runIds)).flatMap(({ id, twin }) => (twin === null ? [id] : []));
      const unknown = yield* attempt("all", () => unknownRunIds(orm, runIds));
      return { settled: [...settled, ...unknown] };
    }),
});

export const checkRemoval = useCase({
  ...contract.checkRemoval,
  deps: ["db", "configStore"],
  run: (deps, held) =>
    Effect.gen(function* () {
      const { factoryId, host, trigger, apply, pass } = yield* heldCleanup(deps.db, held);
      const config = deps.configStore.getConfig();
      return {
        // As it was started, as far as remove lets it now.
        mayRemove: apply && mayRemove(config, trigger),
        rules: standingRules(config, factoryId === DISK_CLEANUP_FACTORY_ID ? "disk" : "worktrees", { host, trigger, apply, pass }),
        at: new Date().toISOString(),
      };
    }),
});

export const cleanupUseCases = [getCleanups, startCleanup, setCleanupSettings, putCleanupPath, removeCleanupPath, putCleanupWorktrees, removeCleanupWorktrees, checkRuns, checkRemoval] as const;
