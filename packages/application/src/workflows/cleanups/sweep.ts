/**
 * What the control plane does by itself for the clean-ups of machines: it writes down what each one that ended came to,
 * tells a person of what needs them, and starts the clean-ups that are due, on a schedule or because a disk is low.
 */
import {
  appendFactoryEvent,
  CLEANUP_ENDED,
  type CleanupEnded,
  type CleanupRun,
  cleanupsToSettle,
  DISK_CLEANUP_FACTORY_ID,
  entryOutcome,
  findEntry,
  isCleanupSettled,
  lastCleanups,
  makeFactoryEventEnvelope,
  WORKTREE_CLEANUP_FACTORY_ID,
} from "@domains/factory-runs";
import { machinesOffering, type MachineSpace } from "@domains/hosts";
import { cleanDisk, CleanupEnd, type DiskSpace, END_STEP, isLow, machineCapability, shortPath, type SpaceSettings } from "@factorify/cleanup";
import type { FactorifyConfig } from "@factorify/config";
import { workflowKey } from "@factorify/sdk/protocol";
import { inTransaction } from "@factorify/runtime";
import { Effect, Option, Schema } from "effect";
import type { ControlPlaneError } from "../../platform/schemas";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { counted, gigabytes } from "../../platform/words";
import { notify } from "../notify";
import { holdsFor, mayRemove, startCleanup } from "./start";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 1024 ** 3;
/** Ended clean-ups written down in one sweep; the next sweep goes on. */
const SETTLED_PER_SWEEP = 50;
/** A person is told of the same trouble with a machine again after this long. */
const TOLD_AGAIN_MINUTES = 12 * 60;
const ACTOR = "system:cleanup";

export const SWEEP_DEPS = ["db", "configStore", "instrumentation", "bus", "alerts", "notifier"] as const;
type SweepDeps = Pick<ControlPlaneDeps, (typeof SWEEP_DEPS)[number]>;

/** The workflow that a worker must have to clean up its machine. */
export const DISK_WORKFLOW = workflowKey(cleanDisk(() => undefined));
/** What a worker offers to say which machine it is on. */
export const MACHINE_PREFIX = machineCapability("");

/** The machines whose workers can clean them up now. */
export const cleanableMachines = (db: SweepDeps["db"]): ReadonlyArray<MachineSpace> => machinesOffering(db.orm, { workflow: DISK_WORKFLOW, prefix: MACHINE_PREFIX });

/** What a machine's disk held when its worker last said. A disk whose size is not known is held to the threshold in GB alone. */
export const diskOf = ({ freeGb, totalGb }: MachineSpace): DiskSpace | null =>
  freeGb === null ? null : { freeBytes: freeGb * GB, totalBytes: totalGb === null || totalGb <= 0 ? Number.POSITIVE_INFINITY : totalGb * GB };

export const spaceOf = ({ cleanup }: FactorifyConfig): SpaceSettings => ({
  minFreeGb: cleanup.minFreeGb,
  minFreePct: cleanup.minFreePct,
  targetFreeGb: cleanup.targetFreeGb,
  targetFreePct: cleanup.targetFreePct,
});

const decodeEnd = Schema.decodeUnknownOption(CleanupEnd);

/** What the step `end` of a clean-up says it came to, if it got that far. */
const endOf = (db: SweepDeps["db"], runId: string): CleanupEnd | undefined => {
  const entry = findEntry(db.orm, runId, END_STEP);
  const outcome = entry && entryOutcome(entry);
  return outcome?.ok ? Option.getOrUndefined(decodeEnd(outcome.value)) : undefined;
};

/** What its event says of a clean-up that ended. */
const endedOf = (run: CleanupRun, end: CleanupEnd | undefined): CleanupEnded => ({
  host: run.host,
  trigger: run.trigger,
  status: run.status,
  applied: end?.applied ?? false,
  plannedCount: end?.planned.count ?? 0,
  plannedBytes: end?.planned.bytes ?? 0,
  removedCount: end?.removed.count ?? 0,
  removedBytes: end?.removed.bytes ?? 0,
  failed: end?.failed ?? 0,
  refused: end?.refused?.code ?? null,
  why: end?.refused?.message ?? (end === undefined ? (run.lastError ?? `It ended ${run.status} before it said what it came to`) : null),
  freeBytesBefore: end?.freeBytesBefore ?? null,
  freeBytesAfter: end?.freeBytesAfter ?? null,
  kept: shortPath((end?.kept ?? []).map(({ reason, count }) => `${reason} ${count}`).join(", "), 1000),
  firstLook: (end?.firstLook ?? []).join(", "),
  firstLookOwed: (end?.firstLookOwed ?? []).join(", "),
  looked: (end?.looked ?? []).join(" "),
});

const kindOf = (run: CleanupRun) => (run.factoryId === DISK_CLEANUP_FACTORY_ID ? "disk" : "worktrees");

/**
 * Whether a person is to be asked to remove what a clean-up of a disk that started by itself only planned: space is
 * low there, and while remove = "when_asked" only a person can let it go.
 */
const askToRemove = (deps: SweepDeps, run: CleanupRun, ended: CleanupEnded): boolean => {
  const config = deps.configStore.getConfig();
  if (config.cleanup.remove !== "when_asked" || kindOf(run) !== "disk" || ended.applied || ended.trigger === "asked" || ended.plannedCount === 0) return false;
  const machine = cleanableMachines(deps.db).find(({ host }) => host === run.host);
  return machine !== undefined && isLow(diskOf(machine), spaceOf(config));
};

/** What a person is told of a clean-up that needs them, or nothing. One that a person stopped needs nobody. */
const noticeOf = (run: CleanupRun, ended: CleanupEnded, lowAndAsked: boolean) => {
  const what = `The clean-up of the ${kindOf(run) === "disk" ? "disk" : "worktrees"} of ${run.host}`;
  const look = `See what it planned: pnpm factorify cp runs.entries --runId ${run.id}`;
  const why = shortPath(ended.why ?? "", 1000);
  const owed = ended.firstLookOwed === "" ? "" : `It could not look with the new rules ${ended.firstLookOwed} yet, so the next clean-up that starts by itself only plans with them. `;
  if (run.status === "cancelled" || run.status === "terminated") return undefined;
  if (run.status !== "passed") return { title: `${what} did not finish`, detail: `${why} ${look}`, reason: "failed" };
  if (ended.refused !== null) return { title: `${what} removed nothing`, detail: `${why} ${owed}${look}`, reason: ended.refused };
  if (ended.failed > 0) return { title: `${what} could not remove everything`, detail: `${counted(ended.failed, "place")} could not be removed. ${look}`, reason: "failed_places" };
  // One that might not remove anyway only planned with every rule, and so does the next.
  if (ended.firstLook !== "" && ended.applied) {
    return {
      title: `${what} has a new rule to look at`,
      detail: `It only planned with the new rules ${ended.firstLook}, which remove from the next clean-up on. To keep them from that, change them in config.toml or set remove = "when_asked" under [cleanup]. ${owed}${look}`,
      reason: "first_look",
    };
  }
  if (lowAndAsked) {
    return {
      title: `The disk of ${run.host} is low on space`,
      detail: `Its clean-ups only plan while remove = "when_asked" under [cleanup]: ${counted(ended.plannedCount, "place")} (${gigabytes(ended.plannedBytes)}) could go. To remove them: pnpm factorify cp cleanups.start --host ${run.host} --kind disk --apply true. ${owed}${look}`,
      reason: "low_space",
    };
  }
  if (owed !== "") return { title: `${what} could not look at a new rule`, detail: `${owed}${look}`, reason: "first_look_owed" };
  return undefined;
};

/** Write down what each clean-up that ended came to, once, and tell a person of what needs them. */
const settleCleanups = (deps: SweepDeps, now: Date): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    for (const run of cleanupsToSettle(deps.db.orm, SETTLED_PER_SWEEP)) {
      const ended = endedOf(run, endOf(deps.db, run.id));
      const event = yield* inTransaction(deps.db.orm, (tx) =>
        isCleanupSettled(tx, run.id)
          ? undefined
          : appendFactoryEvent(tx, makeFactoryEventEnvelope({ eventType: CLEANUP_ENDED[run.factoryId], actor: ACTOR, runId: run.id, factoryId: run.factoryId, occurredAt: now.toISOString(), payload: ended }))
              .event,
      );
      if (event === undefined) continue;
      deps.instrumentation.announce(event);
      const notice = noticeOf(run, ended, askToRemove(deps, run, ended));
      if (notice === undefined) continue;
      yield* notify(deps, {
        factoryId: run.factoryId,
        runId: run.id,
        kind: "cleanup_needs_you",
        title: notice.title,
        detail: notice.detail,
        needsYou: true,
        once: { key: `cleanup:${run.host}:${kindOf(run)}:${notice.reason}`, minutes: TOLD_AGAIN_MINUTES },
      });
    }
  });

/** How long ago the last of these clean-ups was started. One dated later than now is from a clock that was ahead, and holds nothing back. */
const sinceLast = (runs: ReadonlyArray<CleanupRun>, now: Date): number => {
  const [last] = runs;
  const ago = last === undefined ? Number.POSITIVE_INFINITY : now.getTime() - Date.parse(last.createdAt);
  return Number.isFinite(ago) && ago >= 0 ? ago : Number.POSITIVE_INFINITY;
};

/** How many of the last clean-ups, the newest first, were started one after another because space was low. */
export const lowInARow = (runs: ReadonlyArray<CleanupRun>): number => {
  const broken = runs.findIndex(({ trigger }) => trigger !== "low_space");
  return broken === -1 ? runs.length : broken;
};

/** Why a clean-up of a machine's disk is due now, or nothing when none is. */
export const diskDue = (config: FactorifyConfig, machine: MachineSpace, runs: ReadonlyArray<CleanupRun>, now: Date): { readonly trigger: "schedule" | "low_space"; readonly pass: number } | undefined => {
  const { cleanup } = config;
  const ago = sinceLast(runs, now);
  // One that starts because space is low removes nothing unless remove = "always", so passes one after another would change nothing.
  if (mayRemove(config, "low_space") && isLow(diskOf(machine), spaceOf(config))) {
    const passes = lowInARow(runs);
    if (passes < cleanup.lowSpacePasses && ago >= cleanup.lowSpaceEveryMinutes * MINUTE) return { trigger: "low_space", pass: passes + 1 };
  }
  return cleanup.everyHours > 0 && ago >= cleanup.everyHours * HOUR ? { trigger: "schedule", pass: 1 } : undefined;
};

/** Whether a clean-up of a machine's worktrees is due now. */
export const worktreesDue = (config: FactorifyConfig, host: string, runs: ReadonlyArray<CleanupRun>, now: Date): boolean =>
  config.cleanup.worktreesEveryHours > 0 &&
  config.cleanupWorktrees.some(({ hosts }) => holdsFor(hosts, host)) &&
  sinceLast(runs, now) >= config.cleanup.worktreesEveryHours * HOUR;

/** Start the clean-ups that are due. One that waits for another on the same machine starts at a later sweep. */
const startDue = (deps: SweepDeps, now: Date): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const config = deps.configStore.getConfig();
    for (const machine of cleanableMachines(deps.db)) {
      const { host } = machine;
      const disk = diskDue(config, machine, lastCleanups(deps.db.orm, { factoryId: DISK_CLEANUP_FACTORY_ID, host, limit: config.cleanup.lowSpacePasses + 1 }), now);
      const started = disk ? yield* startCleanup(deps, "disk", { host, trigger: disk.trigger, apply: true, pass: disk.pass, actor: ACTOR, now }) : undefined;
      if (started !== undefined && "runId" in started) continue;
      if (worktreesDue(config, host, lastCleanups(deps.db.orm, { factoryId: WORKTREE_CLEANUP_FACTORY_ID, host, limit: 1 }), now)) {
        yield* startCleanup(deps, "worktrees", { host, trigger: "schedule", apply: true, pass: 1, actor: ACTOR, now });
      }
    }
  });

/** What the control plane does for clean-ups on each maintenance pass. */
export const sweepCleanups = (deps: SweepDeps, now: Date): Effect.Effect<void, ControlPlaneError> => Effect.andThen(settleCleanups(deps, now), startDue(deps, now));

/** How much a clean-up freed, in words. */
export const freedInWords = ({ removedCount, removedBytes, applied, plannedCount, plannedBytes }: CleanupEnded): string =>
  applied ? `removed ${counted(removedCount, "place")} (${gigabytes(removedBytes)})` : `only planned, ${counted(plannedCount, "place")} (${gigabytes(plannedBytes)}) could go`;
