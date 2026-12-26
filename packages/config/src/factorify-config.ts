/** The settings of config.toml, and what they are when it does not say. Safe in a browser. */
import { Schema } from "effect";

/** The longest a worker's lease may last. */
export const LEASE_TTL_MAX_SEC = 3600;

const FactorifyQueueConfigSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["intake", "resource"]),
  maxConcurrency: Schema.Finite,
  /** Null means no spend cap on this queue (default). */
  spendCapMillicents: Schema.NullOr(Schema.Finite),
});
export type FactorifyQueueConfig = typeof FactorifyQueueConfigSchema.Type;

/** What is set for one provider of the Providers page. A provider without a block goes by what is set for all. */
const FactorifyProviderConfigSchema = Schema.Struct({
  /** The id it was registered with. */
  id: Schema.String,
  /** The part of each of its limits that is kept back, in percent. Null goes by [provider_pacing]. */
  reserveFloorPct: Schema.NullOr(Schema.Finite),
  /** Whether nobody asks it once only its reserve is left. Otherwise it is only asked after the others. */
  stopAtReserve: Schema.Boolean,
});
export type FactorifyProviderConfig = typeof FactorifyProviderConfigSchema.Type;

/** Another machine that `factorify update --all` keeps up to date. */
const FactorifyMachineSchema = Schema.Struct({
  /** What it is called here. */
  name: Schema.String,
  /** What to type after `ssh` to reach it. */
  ssh: Schema.String,
  /** The Factorify checkout on it. */
  folder: Schema.String,
  /** Git-ignored folders in verticals/ that are copied there first. */
  verticals: Schema.Array(Schema.String),
});
export type FactorifyMachine = typeof FactorifyMachineSchema.Type;

/** Whether a clean-up removes what it planned: also when it started by itself, only when a person asked, or never. */
export const CleanupRemoveSchema = Schema.Literals(["always", "when_asked", "never"]);
export type CleanupRemove = typeof CleanupRemoveSchema.Type;

/** A folder whose contents may go, as [[cleanup_paths]] says. */
export const CleanupPathConfigSchema = Schema.Struct({
  /** What it is called in plans, events and the workbench. Unique. */
  name: Schema.String,
  /** As written: absolute, or `~/` for the home folder of the machine it is cleaned on. */
  root: Schema.String,
  /** The machines it holds for, by their host names, or `*` for every one. */
  hosts: Schema.Array(Schema.String),
  /** Each entry this many levels below the root is one place, which goes whole or not at all. */
  unitDepth: Schema.Finite,
  /** Patterns with `*` and `?` that a place's own name must match. */
  names: Schema.Array(Schema.String),
  /** A place goes once nothing in it changed for this many days. */
  unchangedDays: Schema.Finite,
  /** Sooner, while its disk is low. Null waits as long as ever. */
  unchangedDaysWhenLow: Schema.NullOr(Schema.Finite),
  /** File names that keep a place, besides KEEP. */
  keepMarkers: Schema.Array(Schema.String),
});
export type CleanupPathConfig = typeof CleanupPathConfigSchema.Type;

/** How a branch is shown to be in the default branch: its last commit is there, or all of its changes are. */
export const MergedBySchema = Schema.Literals(["tip", "content"]);

/** A git repository whose linked worktrees may go, as [[cleanup_worktrees]] says. */
export const CleanupWorktreesConfigSchema = Schema.Struct({
  /** As written: absolute, or `~/`. Unique. */
  repo: Schema.String,
  hosts: Schema.Array(Schema.String),
  /** The remote that a branch must be pushed to and merged on. */
  remote: Schema.String,
  /** Empty: what the remote calls its default branch, else main, else master. */
  defaultBranch: Schema.String,
  mergedBy: Schema.Array(MergedBySchema),
  /** Fetch from the remote before looking. Without it the refs it last fetched decide. */
  fetch: Schema.Boolean,
  /** A worktree goes once it is this old... */
  minAgeHours: Schema.Finite,
  /** ...and nothing in it changed for this many days. */
  unchangedDays: Schema.Finite,
  /** Ignored files and folders that may go with a worktree, by name or pattern. Any other ignored file keeps it. */
  ignoredMayGo: Schema.Array(Schema.String),
  /** Only worktrees in these folders, when there are any. */
  inside: Schema.Array(Schema.String),
});
export type CleanupWorktreesConfig = typeof CleanupWorktreesConfigSchema.Type;

export const CleanupSettingsSchema = Schema.Struct({
  remove: CleanupRemoveSchema,
  /** Hours from one clean-up of a machine to the next. 0: only when asked or when space is low. */
  everyHours: Schema.Finite,
  /** Space is low below the smaller of these two. 0 GB never looks at free space. */
  minFreeGb: Schema.Finite,
  minFreePct: Schema.Finite,
  /** A clean-up because of low space goes on until the smaller of these is free. */
  targetFreeGb: Schema.Finite,
  targetFreePct: Schema.Finite,
  /** The folder of a finished run goes once nothing in it changed for this long, or this long while its disk is low. */
  runFoldersUnchangedDays: Schema.Finite,
  runFoldersUnchangedDaysWhenLow: Schema.Finite,
  /** Hours from one clean-up of a machine's worktrees to the next. 0: only when asked. */
  worktreesEveryHours: Schema.Finite,
  /** While space stays low, a clean-up starts at most this often, and at most this many follow each other. */
  lowSpaceEveryMinutes: Schema.Finite,
  lowSpacePasses: Schema.Finite,
  /** How long a clean-up may look before it plans with what it saw. */
  planMinutes: Schema.Finite,
  /** A place with more files and folders than this is kept without being checked to the end. */
  entriesPerPlace: Schema.Finite,
});
export type CleanupSettings = typeof CleanupSettingsSchema.Type;

export const FactorifyConfigSchema = Schema.Struct({
  controlPlane: Schema.Struct({
    /** A file of environment variables where the CLI looks for the worker token. */
    secretsEnvPath: Schema.String,
  }),
  storage: Schema.Struct({
    /** The largest finished file a worker may send through the control plane. */
    workerUploadMaxMb: Schema.Finite,
    /** Opt-in: move the finished files of closed runs from the artifacts folder to R2. Needs R2. */
    moveLocalFilesToR2: Schema.Boolean,
    /** A file moves once its run has been closed this long. */
    localFilesMaxAgeDays: Schema.Finite,
    /** Below this much free disk, files of closed runs move whatever their age. 0 looks at age alone. */
    localFilesMinFreeGb: Schema.Finite,
  }),
  /** Removing what is safe to remove on each machine with a worker. */
  cleanup: CleanupSettingsSchema,
  cleanupPaths: Schema.Array(CleanupPathConfigSchema),
  cleanupWorktrees: Schema.Array(CleanupWorktreesConfigSchema),
  /** Copies of the database in R2. Needs R2. */
  backups: Schema.Struct({
    /** Hours from one copy to the next. 0 makes none by itself. */
    everyHours: Schema.Finite,
    /** How many copies stay in the bucket. */
    keepLatest: Schema.Finite,
  }),
  spend: Schema.Struct({
    /** Spend caps are OFF by default; set enforced = true in config.toml to activate hard caps. */
    enforced: Schema.Boolean,
    perRunMaxMillicents: Schema.NullOr(Schema.Finite),
    dailyUtcMaxMillicents: Schema.NullOr(Schema.Finite),
    allowedBilledProviders: Schema.Array(Schema.String),
  }),
  alerts: Schema.Struct({
    fromAddress: Schema.String,
    toAddress: Schema.String,
    dedupeCooldownMinutes: Schema.Finite,
    andonConsecutiveFailures: Schema.Finite,
  }),
  workers: Schema.Struct({
    heartbeatIntervalSec: Schema.Finite,
    leaseReclaimTtlSec: Schema.Finite,
  }),
  /**
   * Opt-in: a run whose arm the control plane chooses goes more often to arms whose agents have plenty left of
   * their limits, and less often to arms whose agents would run out before their limits start again.
   */
  providerPacing: Schema.Struct({
    enabled: Schema.Boolean,
    /** For each provider without one of its own: an arm is left out, while another can be chosen, once this much or less is left of a limit it uses up. */
    reserveFloorPct: Schema.Finite,
    /** The most and the least that an arm's draw is multiplied by. */
    maxBoostMultiplier: Schema.Finite,
    minThrottleMultiplier: Schema.Finite,
  }),
  /**
   * Opt-in: each queue finds how many runs at once it can take, between its minimum and its maximum,
   * as TCP finds how fast it can send. Off, a queue always takes up to its maximum.
   */
  adaptiveQueues: Schema.Struct({
    enabled: Schema.Boolean,
    /** One more run at once after this many good runs in a row while the queue was full. */
    growAfterRuns: Schema.Finite,
    /** What the limit is multiplied by when a run meets a rate limit, an overload or a lack of memory. */
    shrinkFactor: Schema.Finite,
    /** How long the limit then stays where it is. */
    cooldownSec: Schema.Finite,
    /**
     * Steps this many times slower than they usually are count as an overload. 0 ignores how long they take:
     * where work may be short or long, long work would keep the limit low.
     */
    slowStepFactor: Schema.Finite,
  }),
  /** Opt-in: an agent reads what went wrong in a factory's runs and proposes better instructions, as a candidate arm. */
  gepa: Schema.Struct({
    enabled: Schema.Boolean,
    /** Propose by itself after this many more finished runs of a factory. 0 waits to be asked. */
    everyRuns: Schema.Finite,
    /** The most proposals for all factories in one UTC day, asked for or not. */
    maxPerDay: Schema.Finite,
    /** A factory with this many candidates nobody has decided on gets no more by itself. */
    maxOpenCandidates: Schema.Finite,
    /** The most runs one proposal learns from. */
    maxTraces: Schema.Finite,
    /** The provider instance that proposes, and its model and reasoning; empty for its own default. */
    provider: Schema.String,
    model: Schema.String,
    reasoning: Schema.String,
  }),
  runs: Schema.Struct({
    /** A run holding this many waiting or delivered signals refuses new ones. */
    maxOpenSignalsPerRun: Schema.Finite,
    /** The largest signal payload a run accepts, in UTF-8 bytes. */
    signalPayloadMaxBytes: Schema.Finite,
    /** A run with this many child runs refuses to spawn another. */
    maxChildrenPerRun: Schema.Finite,
    /**
     * What a child run spawned without a policy does when its parent closes first: `terminate`
     * ends it, `request_cancel` cancels it (at once, or when its running attempt completes) and
     * `abandon` leaves it running.
     */
    parentClosePolicy: Schema.Literals(["terminate", "request_cancel", "abandon"]),
  }),
  queues: Schema.Array(FactorifyQueueConfigSchema),
  schedules: Schema.Struct({
    /** A due slot older than this when the scheduler sees it is skipped as missed, not fired. */
    catchUpWindowSec: Schema.Finite,
  }),
  retention: Schema.Struct({
    /** Closed-run history (journal, signals, activities, spans) is pruned this long after the run closed. */
    closedRunHistoryDays: Schema.Finite,
  }),
  /**
   * How a run is retried after a retryable failure or a lost lease: the wait before attempt
   * n + 1 is min(maxIntervalSec, initialIntervalSec x backoffCoefficient^(n - 1)), and a run that has
   * used up maxAttempts tries is failed or dead-lettered instead.
   */
  retry: Schema.Struct({
    initialIntervalSec: Schema.Finite,
    backoffCoefficient: Schema.Finite,
    maxIntervalSec: Schema.Finite,
    maxAttempts: Schema.Finite,
  }),
  machines: Schema.Array(FactorifyMachineSchema),
  providers: Schema.Array(FactorifyProviderConfigSchema),
});
export type FactorifyConfig = typeof FactorifyConfigSchema.Type;

/** A setting in config.toml that does not count as it is written, and what does. */
export const ConfigWarningSchema = Schema.Struct({
  /** The line of config.toml it is about, from 1. */
  line: Schema.Finite,
  /** As in "storage.r2_bucket", or only the name of a table. */
  setting: Schema.String,
  /** What does nothing, or what is used instead of what is written. */
  message: Schema.String,
});
export type ConfigWarning = typeof ConfigWarningSchema.Type;

/** Where the control plane listens and keeps things when its environment variables do not say. */
export const CONTROL_PLANE_DEFAULTS = {
  host: "127.0.0.1",
  port: 4310,
  sqlitePath: "~/.local/state/factorify/factorify.db",
  configPath: "~/.config/factorify/config.toml",
} as const;

/** How long launchd gives a service of ours to stop, before it ends it with force. A worker plans its stop by this. */
export const STOP_TIMEOUT_SEC = 20;

export const defaultFactorifyConfig: FactorifyConfig = {
  controlPlane: {
    secretsEnvPath: "~/.config/factorify/runtime.env",
  },
  storage: {
    workerUploadMaxMb: 2048,
    moveLocalFilesToR2: false,
    localFilesMaxAgeDays: 30,
    localFilesMinFreeGb: 0,
  },
  cleanup: {
    remove: "always",
    everyHours: 6,
    minFreeGb: 50,
    minFreePct: 10,
    targetFreeGb: 100,
    targetFreePct: 20,
    runFoldersUnchangedDays: 7,
    runFoldersUnchangedDaysWhenLow: 1,
    worktreesEveryHours: 24,
    lowSpaceEveryMinutes: 60,
    lowSpacePasses: 20,
    planMinutes: 15,
    entriesPerPlace: 1_000_000,
  },
  cleanupPaths: [],
  cleanupWorktrees: [],
  backups: {
    everyHours: 24,
    keepLatest: 3,
  },
  spend: {
    enforced: false,
    perRunMaxMillicents: null,
    dailyUtcMaxMillicents: null,
    allowedBilledProviders: [],
  },
  alerts: {
    fromAddress: "",
    toAddress: "",
    dedupeCooldownMinutes: 30,
    andonConsecutiveFailures: 3,
  },
  workers: {
    heartbeatIntervalSec: 15,
    leaseReclaimTtlSec: 90,
  },
  providerPacing: {
    enabled: false,
    reserveFloorPct: 5,
    maxBoostMultiplier: 1.8,
    minThrottleMultiplier: 0.25,
  },
  adaptiveQueues: {
    enabled: false,
    growAfterRuns: 3,
    shrinkFactor: 0.5,
    cooldownSec: 60,
    slowStepFactor: 0,
  },
  gepa: {
    enabled: false,
    everyRuns: 0,
    maxPerDay: 3,
    maxOpenCandidates: 2,
    maxTraces: 8,
    provider: "claude",
    model: "",
    reasoning: "",
  },
  runs: {
    maxOpenSignalsPerRun: 200,
    signalPayloadMaxBytes: 65_536,
    maxChildrenPerRun: 100,
    parentClosePolicy: "request_cancel",
  },
  queues: [
    {
      id: "default",
      kind: "intake",
      maxConcurrency: 3,
      spendCapMillicents: null,
    },
  ],
  schedules: {
    catchUpWindowSec: 3600,
  },
  retention: {
    closedRunHistoryDays: 90,
  },
  retry: {
    initialIntervalSec: 30,
    backoffCoefficient: 2,
    maxIntervalSec: 600,
    maxAttempts: 5,
  },
  machines: [],
  providers: [],
};

type ReserveSettings = Pick<FactorifyConfig, "providerPacing" | "providers">;

/** The part of a provider's limits that is kept back. */
export const ProviderReserveSchema = Schema.Struct({
  /** In percent of each limit. */
  floorPct: Schema.Finite,
  /** Whether its own block in config.toml says so, and not what is set for all. */
  isOwn: Schema.Boolean,
  /** False while provider pacing is off: nothing goes by a reserve then. */
  isKept: Schema.Boolean,
  /** There when it is not asked at all once only its reserve is left: a step that has nobody else waits. */
  stops: Schema.optionalKey(Schema.Literal(true)),
});

export const reserveOf = ({ providerPacing, providers }: ReserveSettings, providerId: string): typeof ProviderReserveSchema.Type => {
  const { reserveFloorPct: own = null, stopAtReserve = false } = providers.find(({ id }) => id === providerId) ?? {};
  return { floorPct: own ?? providerPacing.reserveFloorPct, isOwn: own !== null, isKept: providerPacing.enabled, ...(stopAtReserve ? { stops: true } : {}) };
};

/** What pacing goes by, with the reserve of each provider. */
export const pacingOf = (config: ReserveSettings) => ({
  ...config.providerPacing,
  reserveFloorOf: (providerId: string): number => reserveOf(config, providerId).floorPct,
});
