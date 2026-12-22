export type ApprovalMode = "needs_human_approve" | "auto_approve";

export interface ApprovalGateConfig {
  readonly mode: ApprovalMode;
  readonly autoApproveIf?: {
    readonly minRubricScore?: number;
    readonly maxBlockers?: number;
    readonly requireDeterministicPass?: boolean;
  };
  readonly fallbackOnConditionFail?: "needs_human_approve" | "reject" | "rewind";
}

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
    readonly host: string;
    readonly port: number;
    readonly sqlitePath: string;
    readonly configTomlPath: string;
    readonly secretsEnvPath: string;
    readonly authMode: "tailscale-trusted" | "bearer";
  };
  readonly storage: {
    readonly r2AccountId: string;
    readonly r2Bucket: string;
    readonly r2SecretRefPrefix: string;
    readonly evictIntermediateAfterRun: boolean;
    readonly r2BackupRequired: boolean;
    readonly localFinalMinFreeGb: number;
    readonly localFinalMaxAgeDays: number;
    /** The largest finished file a worker may send through the control plane. */
    readonly workerUploadMaxMb: number;
  };
  readonly enrichment: {
    /** Optional output enrichment (transcription, multimodal embeddings, custom schema extractors). */
    readonly enabled: boolean;
    /** Lightweight media probing (ffprobe / image headers) executed on registered workers. */
    readonly autoProbeMedia: boolean;
    /** Registered worker capabilities responsible for optional enrichment tasks. */
    readonly workerCapabilities: ReadonlyArray<string>;
    readonly defaultEnricherIds: ReadonlyArray<string>;
  };
  readonly spend: {
    /** Spend caps are OFF by default; set enforced = true in config.toml to activate hard caps. */
    readonly enforced: boolean;
    readonly perRunMaxMillicents: number | null;
    readonly dailyUtcMaxMillicents: number | null;
    readonly allowedBilledProviders: ReadonlyArray<string>;
    readonly oauthReserveFloorPct: number;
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
    readonly defaultTransport: "outbound-http-bearer";
    readonly primaryAgentBridgeHost: string;
  };
  readonly approvals: {
    readonly humanReviewDefault: ApprovalGateConfig;
    readonly componentPromotionDefault: ApprovalGateConfig;
    readonly gepaCandidatePromotionDefault: ApprovalGateConfig;
  };
  readonly optimizer: {
    readonly autoTriggerEnabled: boolean;
    readonly autoTriggerEveryRuns: number;
    readonly maxCashUsdPerCycle: number;
  };
  readonly providerPacing: {
    /** Opt-in weekly quota pacing across multiple coding-model bandit arms. */
    readonly enabled: boolean;
    readonly reserveFloorPct: number;
    readonly maxBoostMultiplier: number;
    readonly minThrottleMultiplier: number;
  };
  readonly ui: {
    readonly mobileEntryRoute: "/annotate";
    readonly desktopEntryRoute: "/";
    readonly defaultUnannotatedOnly: boolean;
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
   * How a run is retried after a retryable stage failure or a lost lease: the wait before attempt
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

export const defaultFactorifyConfig: FactorifyConfig = {
  controlPlane: {
    host: "127.0.0.1",
    port: 4310,
    sqlitePath: "~/.local/state/factorify/factorify.db",
    configTomlPath: "~/.config/factorify/config.toml",
    secretsEnvPath: "~/.config/factorify/runtime.env",
    authMode: "tailscale-trusted",
  },
  storage: {
    r2AccountId: "",
    r2Bucket: "factorify-artifacts",
    r2SecretRefPrefix: "",
    evictIntermediateAfterRun: true,
    r2BackupRequired: true,
    localFinalMinFreeGb: 150,
    localFinalMaxAgeDays: 14,
    workerUploadMaxMb: 2048,
  },
  enrichment: {
    enabled: false,
    autoProbeMedia: true,
    workerCapabilities: ["enrich:transcribe", "enrich:embed"],
    defaultEnricherIds: [],
  },
  spend: {
    enforced: false,
    perRunMaxMillicents: null,
    dailyUtcMaxMillicents: null,
    allowedBilledProviders: [],
    oauthReserveFloorPct: 10,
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
    defaultTransport: "outbound-http-bearer",
    primaryAgentBridgeHost: "",
  },
  approvals: {
    humanReviewDefault: {
      mode: "needs_human_approve",
    },
    componentPromotionDefault: {
      mode: "needs_human_approve",
      autoApproveIf: {
        minRubricScore: 88,
        maxBlockers: 0,
        requireDeterministicPass: true,
      },
      fallbackOnConditionFail: "needs_human_approve",
    },
    gepaCandidatePromotionDefault: {
      mode: "needs_human_approve",
    },
  },
  optimizer: {
    autoTriggerEnabled: false,
    autoTriggerEveryRuns: 25,
    maxCashUsdPerCycle: 2.0,
  },
  providerPacing: {
    enabled: false,
    reserveFloorPct: 5,
    maxBoostMultiplier: 1.8,
    minThrottleMultiplier: 0.25,
  },
  ui: {
    mobileEntryRoute: "/annotate",
    desktopEntryRoute: "/",
    defaultUnannotatedOnly: true,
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
    readonly enrichment: Partial<FactorifyConfig["enrichment"]>;
    readonly spend: Partial<FactorifyConfig["spend"]>;
    readonly alerts: Partial<FactorifyConfig["alerts"]>;
    readonly workers: Partial<FactorifyConfig["workers"]>;
    readonly approvals: Partial<FactorifyConfig["approvals"]>;
    readonly optimizer: Partial<FactorifyConfig["optimizer"]>;
    readonly providerPacing: Partial<FactorifyConfig["providerPacing"]>;
    readonly ui: Partial<FactorifyConfig["ui"]>;
    readonly runs: Partial<FactorifyConfig["runs"]>;
    readonly queues: ReadonlyArray<FactorifyQueueConfig>;
    readonly schedules: Partial<FactorifyConfig["schedules"]>;
    readonly retention: Partial<FactorifyConfig["retention"]>;
    readonly retry: Partial<FactorifyConfig["retry"]>;
  }>,
): FactorifyConfig => ({
  controlPlane: { ...defaultFactorifyConfig.controlPlane, ...overrides.controlPlane },
  storage: { ...defaultFactorifyConfig.storage, ...overrides.storage },
  enrichment: { ...defaultFactorifyConfig.enrichment, ...overrides.enrichment },
  spend: { ...defaultFactorifyConfig.spend, ...overrides.spend },
  alerts: { ...defaultFactorifyConfig.alerts, ...overrides.alerts },
  workers: { ...defaultFactorifyConfig.workers, ...overrides.workers },
  approvals: { ...defaultFactorifyConfig.approvals, ...overrides.approvals },
  optimizer: { ...defaultFactorifyConfig.optimizer, ...overrides.optimizer },
  providerPacing: { ...defaultFactorifyConfig.providerPacing, ...overrides.providerPacing },
  ui: { ...defaultFactorifyConfig.ui, ...overrides.ui },
  runs: { ...defaultFactorifyConfig.runs, ...overrides.runs },
  queues: overrides.queues ?? defaultFactorifyConfig.queues,
  schedules: { ...defaultFactorifyConfig.schedules, ...overrides.schedules },
  retention: { ...defaultFactorifyConfig.retention, ...overrides.retention },
  retry: { ...defaultFactorifyConfig.retry, ...overrides.retry },
});
