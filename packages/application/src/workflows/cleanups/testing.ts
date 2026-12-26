/** A machine called "builder" whose worker can clean it up, and its clean-ups carried out by hand, for tests. */
import { DISK_CLEANUP_FACTORY_ID, lastCleanups, openCleanup, WORKTREE_CLEANUP_FACTORY_ID } from "@domains/factory-runs";
import type { CleanupEnd } from "@factorify/cleanup";
import { type CleanupWorktreesConfig, defaultFactorifyConfig, type FactorifyConfig, IGNORED_MAY_GO } from "@factorify/config";
import { Effect, Schema } from "effect";
import { heartbeatWorker } from "../../features/workers/use-cases";
import { ok, t } from "../run-workflow/testing";
import { sweepCleanups } from "./sweep";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const GB = 1024 ** 3;

/** The settings of a test: those of config.toml when it says nothing, with these clean-up settings. */
export const settings = (cleanup: Partial<FactorifyConfig["cleanup"]> = {}, more: Partial<FactorifyConfig> = {}): FactorifyConfig => ({
  ...defaultFactorifyConfig,
  ...more,
  cleanup: { ...defaultFactorifyConfig.cleanup, ...cleanup },
});

/** A rule that cleans up the worktrees of a repository on "builder". */
export const WORKTREES: CleanupWorktreesConfig = {
  repo: "/srv/app",
  hosts: ["builder"],
  remote: "origin",
  defaultBranch: "",
  mergedBy: ["tip", "content"],
  fetch: false,
  minAgeHours: 24,
  unchangedDays: 3,
  ignoredMayGo: IGNORED_MAY_GO,
  inside: [],
};

/** The worker of "builder" says that its disk of 1000 GB has this much free. */
export const builder = (freeGb: number | undefined) =>
  Effect.gen(function* () {
    yield* t.register("builder-1", { capabilities: ["machine:builder"], workflows: ["factorify-disk-cleanup@1", "factorify-worktree-cleanup@1"] });
    yield* heartbeatWorker.run(t.deps, { workerId: "builder-1", inFlight: 0, ...(freeGb === undefined ? {} : { diskFreeGb: freeGb }), load: { queues: [], cpuBusy: 0, diskTotalGb: 1000 } });
  });

/** Have the control plane look round, as it does on each maintenance pass. */
export const sweep = () => Effect.suspend(() => sweepCleanups(t.deps, new Date()));

/** The clean-ups of the disk of "builder", the newest first. */
export const disks = () =>
  lastCleanups(t.db.orm, { factoryId: DISK_CLEANUP_FACTORY_ID, host: "builder", limit: 50 }).map(({ trigger, pass, apply, status }) => ({ trigger, pass, apply, status }));
/** The clean-ups of the worktrees of "builder", the newest first. */
export const worktrees = () => lastCleanups(t.db.orm, { factoryId: WORKTREE_CLEANUP_FACTORY_ID, host: "builder", limit: 50 }).map(({ trigger, apply, status }) => ({ trigger, apply, status }));

/** The clean-up of "builder" that is under way. */
export const underWay = (): string => openCleanup(t.db.orm, "builder")?.id ?? "none";

/** What a clean-up that removed three places came to. */
export const REMOVED_THREE: CleanupEnd = {
  host: "builder",
  trigger: "schedule",
  applied: true,
  planned: { count: 3, bytes: 3 * GB },
  removed: { count: 3, bytes: 3 * GB },
  kept: [{ reason: "recent", count: 2, bytes: 10, examples: ["/scratch/new"] }],
  failed: 0,
  freeBytesBefore: 20 * GB,
  freeBytesAfter: 23 * GB,
  firstLook: [],
  firstLookOwed: [],
  looked: [],
};

const Fingerprints = Schema.Array(Schema.Struct({ fingerprint: Schema.String }));
const decodeRules = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ payload: Schema.Struct({ paths: Schema.optionalKey(Fingerprints), repos: Schema.optionalKey(Fingerprints) }) })));

/** The fingerprints of the rules of config.toml that a clean-up was started with. */
const rulesOf = (runId: string): ReadonlyArray<string> => {
  const { payload } = decodeRules(t.runRow(runId).manifest_json);
  return [...(payload.paths ?? []), ...(payload.repos ?? [])].map(({ fingerprint }) => fingerprint);
};

/** Carry out the clean-up of "builder" that is under way, as its worker does, to this end: by default it removed three places, and looked with all of its rules. */
export const carryOut = (end?: CleanupEnd) =>
  Effect.gen(function* () {
    const runId = underWay();
    const came = end ?? { ...REMOVED_THREE, looked: rulesOf(runId) };
    const attempt = yield* t.take(runId, "builder-1");
    yield* attempt.step("plan", { at: new Date().toISOString() });
    yield* attempt.step("end", came);
    yield* attempt.finish(ok(came));
    return runId;
  });
