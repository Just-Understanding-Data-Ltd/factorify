export interface FactorifyQueueConfig {
  readonly id: string;
  readonly kind: "intake" | "resource";
  readonly maxConcurrency: number;
  readonly priorityPolicy: "fifo" | "priority" | "deadline";
  /** Null means no spend cap on this queue (default). */
  readonly spendCapMillicents: number | null;
}

/** Another machine that `factorify update --all` keeps up to date. */
export interface FactorifyMachine {
  /** What it is called here. */
  readonly name: string;
  /** What to type after `ssh` to reach it. */
  readonly ssh: string;
  /** The Factorify checkout on it. */
  readonly folder: string;
  /** Git-ignored folders in verticals/ that are copied there first. */
  readonly verticals: ReadonlyArray<string>;
}

export interface FactorifyConfig {
  readonly controlPlane: {
    /** A file of environment variables where the CLI looks for the worker token. */
    readonly secretsEnvPath: string;
  };
  readonly storage: {
    /** The largest finished file a worker may send through the control plane. */
    readonly workerUploadMaxMb: number;
    /** Opt-in: move the finished files of closed runs from the artifacts folder to R2. Needs R2. */
    readonly moveLocalFilesToR2: boolean;
    /** A file moves once its run has been closed this long. */
    readonly localFilesMaxAgeDays: number;
    /** Below this much free disk, files of closed runs move whatever their age. 0 looks at age alone. */
    readonly localFilesMinFreeGb: number;
  };
  readonly spend: {
    /** Spend caps are OFF by default; set enforced = true in config.toml to activate hard caps. */
    readonly enforced: boolean;
    readonly perRunMaxMillicents: number | null;
    readonly dailyUtcMaxMillicents: number | null;
    readonly allowedBilledProviders: ReadonlyArray<string>;
  };
  readonly alerts: {
    readonly fromAddress: string;
    readonly toAddress: string;
    readonly dedupeCooldownMinutes: number;
    readonly andonConsecutiveFailures: number;
  };
  readonly workers: {
    readonly heartbeatIntervalSec: number;
    readonly leaseReclaimTtlSec: number;
  };
  readonly providerPacing: {
    /** Opt-in weekly quota pacing across multiple coding-model bandit arms. */
    readonly enabled: boolean;
    readonly reserveFloorPct: number;
    readonly maxBoostMultiplier: number;
    readonly minThrottleMultiplier: number;
  };
  /**
   * Opt-in: each queue finds how many runs at once it can take, between its minimum and its maximum,
   * as TCP finds how fast it can send. Off, a queue always takes up to its maximum.
   */
  readonly adaptiveQueues: {
    readonly enabled: boolean;
    /** One more run at once after this many good runs in a row while the queue was full. */
    readonly growAfterRuns: number;
    /** What the limit is multiplied by when a run meets a rate limit, an overload or a lack of memory. */
    readonly shrinkFactor: number;
    /** How long the limit then stays where it is. */
    readonly cooldownSec: number;
    /**
     * Steps this many times slower than they usually are count as an overload. 0 ignores how long they take:
     * where work may be short or long, long work would keep the limit low.
     */
    readonly slowStepFactor: number;
  };
  /** Opt-in: an agent reads what went wrong in a factory's runs and proposes better instructions, as a candidate arm. */
  readonly gepa: {
    readonly enabled: boolean;
    /** Propose by itself after this many more finished runs of a factory. 0 waits to be asked. */
    readonly everyRuns: number;
    /** The most proposals for all factories in one UTC day, asked for or not. */
    readonly maxPerDay: number;
    /** A factory with this many candidates nobody has decided on gets no more by itself. */
    readonly maxOpenCandidates: number;
    /** The most runs one proposal learns from. */
    readonly maxTraces: number;
    /** The provider instance that proposes, and its model and reasoning; empty for its own default. */
    readonly provider: string;
    readonly model: string;
    readonly reasoning: string;
  };
  readonly runs: {
    /** A run holding this many waiting or delivered signals refuses new ones. */
    readonly maxOpenSignalsPerRun: number;
    /** The largest signal payload a run accepts, in UTF-8 bytes. */
    readonly signalPayloadMaxBytes: number;
    /** A run with this many child runs refuses to spawn another. */
    readonly maxChildrenPerRun: number;
    /**
     * What a child run spawned without a policy does when its parent closes first: `terminate`
     * ends it, `request_cancel` cancels it (at once, or when its running attempt completes) and
     * `abandon` leaves it running.
     */
    readonly parentClosePolicy: "terminate" | "request_cancel" | "abandon";
  };
  readonly queues: ReadonlyArray<FactorifyQueueConfig>;
  readonly schedules: {
    /** A due slot older than this when the scheduler sees it is skipped as missed, not fired. */
    readonly catchUpWindowSec: number;
  };
  readonly retention: {
    /** Closed-run history (journal, signals, activities, spans) is pruned this long after the run closed. */
    readonly closedRunHistoryDays: number;
  };
  /**
   * How a run is retried after a retryable failure or a lost lease: the wait before attempt
   * n + 1 is min(maxIntervalSec, initialIntervalSec x backoffCoefficient^(n - 1)), and a run that has
   * been claimed maxAttempts times is failed or dead-lettered instead.
   */
  readonly retry: {
    readonly initialIntervalSec: number;
    readonly backoffCoefficient: number;
    readonly maxIntervalSec: number;
    readonly maxAttempts: number;
  };
  readonly machines: ReadonlyArray<FactorifyMachine>;
}

/** Where the control plane listens and keeps things when its environment variables do not say. */
export const CONTROL_PLANE_DEFAULTS = {
  host: "127.0.0.1",
  port: 4310,
  sqlitePath: "~/.local/state/factorify/factorify.db",
  configPath: "~/.config/factorify/config.toml",
  r2Bucket: "factorify-artifacts",
} as const;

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
      priorityPolicy: "priority",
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
};

export const mergeFactorifyConfig = (
  overrides: Partial<{
    readonly controlPlane: Partial<FactorifyConfig["controlPlane"]>;
    readonly storage: Partial<FactorifyConfig["storage"]>;
    readonly spend: Partial<FactorifyConfig["spend"]>;
    readonly alerts: Partial<FactorifyConfig["alerts"]>;
    readonly workers: Partial<FactorifyConfig["workers"]>;
    readonly providerPacing: Partial<FactorifyConfig["providerPacing"]>;
    readonly adaptiveQueues: Partial<FactorifyConfig["adaptiveQueues"]>;
    readonly gepa: Partial<FactorifyConfig["gepa"]>;
    readonly runs: Partial<FactorifyConfig["runs"]>;
    readonly queues: ReadonlyArray<FactorifyQueueConfig>;
    readonly schedules: Partial<FactorifyConfig["schedules"]>;
    readonly retention: Partial<FactorifyConfig["retention"]>;
    readonly retry: Partial<FactorifyConfig["retry"]>;
    readonly machines: ReadonlyArray<FactorifyMachine>;
  }>,
): FactorifyConfig => ({
  controlPlane: { ...defaultFactorifyConfig.controlPlane, ...overrides.controlPlane },
  storage: { ...defaultFactorifyConfig.storage, ...overrides.storage },
  spend: { ...defaultFactorifyConfig.spend, ...overrides.spend },
  alerts: { ...defaultFactorifyConfig.alerts, ...overrides.alerts },
  workers: { ...defaultFactorifyConfig.workers, ...overrides.workers },
  providerPacing: { ...defaultFactorifyConfig.providerPacing, ...overrides.providerPacing },
  adaptiveQueues: { ...defaultFactorifyConfig.adaptiveQueues, ...overrides.adaptiveQueues },
  gepa: { ...defaultFactorifyConfig.gepa, ...overrides.gepa },
  runs: { ...defaultFactorifyConfig.runs, ...overrides.runs },
  queues: overrides.queues ?? defaultFactorifyConfig.queues,
  schedules: { ...defaultFactorifyConfig.schedules, ...overrides.schedules },
  retention: { ...defaultFactorifyConfig.retention, ...overrides.retention },
  retry: { ...defaultFactorifyConfig.retry, ...overrides.retry },
  machines: overrides.machines ?? defaultFactorifyConfig.machines,
});
