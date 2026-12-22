export interface FactorifyQueueConfig {
  readonly id: string;
  readonly kind: "intake" | "resource";
  readonly maxConcurrency: number;
  readonly priorityPolicy: "fifo" | "priority" | "deadline";
  /** Null means no spend cap on this queue (default). */
  readonly spendCapMillicents: number | null;
}

export interface FactorifyConfig {
  readonly controlPlane: {
    /** A file of environment variables where the CLI looks for the worker token. */
    readonly secretsEnvPath: string;
  };
  readonly storage: {
    /** The largest finished file a worker may send through the control plane. */
    readonly workerUploadMaxMb: number;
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
};

export const mergeFactorifyConfig = (
  overrides: Partial<{
    readonly controlPlane: Partial<FactorifyConfig["controlPlane"]>;
    readonly storage: Partial<FactorifyConfig["storage"]>;
    readonly spend: Partial<FactorifyConfig["spend"]>;
    readonly alerts: Partial<FactorifyConfig["alerts"]>;
    readonly workers: Partial<FactorifyConfig["workers"]>;
    readonly providerPacing: Partial<FactorifyConfig["providerPacing"]>;
    readonly runs: Partial<FactorifyConfig["runs"]>;
    readonly queues: ReadonlyArray<FactorifyQueueConfig>;
    readonly schedules: Partial<FactorifyConfig["schedules"]>;
    readonly retention: Partial<FactorifyConfig["retention"]>;
    readonly retry: Partial<FactorifyConfig["retry"]>;
  }>,
): FactorifyConfig => ({
  controlPlane: { ...defaultFactorifyConfig.controlPlane, ...overrides.controlPlane },
  storage: { ...defaultFactorifyConfig.storage, ...overrides.storage },
  spend: { ...defaultFactorifyConfig.spend, ...overrides.spend },
  alerts: { ...defaultFactorifyConfig.alerts, ...overrides.alerts },
  workers: { ...defaultFactorifyConfig.workers, ...overrides.workers },
  providerPacing: { ...defaultFactorifyConfig.providerPacing, ...overrides.providerPacing },
  runs: { ...defaultFactorifyConfig.runs, ...overrides.runs },
  queues: overrides.queues ?? defaultFactorifyConfig.queues,
  schedules: { ...defaultFactorifyConfig.schedules, ...overrides.schedules },
  retention: { ...defaultFactorifyConfig.retention, ...overrides.retention },
  retry: { ...defaultFactorifyConfig.retry, ...overrides.retry },
});
