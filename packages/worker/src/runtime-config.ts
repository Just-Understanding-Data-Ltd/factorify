/** What the parts of a worker share: where files go, who makes media, and how an attempt ended. */
import type { MediaProvider } from "@tx-agent-kit/media-core";

/** How an attempt, or one agent's turn, ended. */
export interface ExecutionOutcome {
  readonly ok: boolean;
  readonly stageId: string;
  readonly durationMs: number;
  readonly costMillicents?: number;
  readonly providerId?: string;
  readonly errorSignature?: string;
  readonly errorMessage?: string;
  /** The failure may not happen again: the run goes back on its queue while it has attempts left. */
  readonly retryable?: boolean;
}

export interface WorkerRuntimeConfig {
  readonly media?: ReadonlyArray<MediaProvider>;
  readonly r2AccountId?: string;
  readonly r2Bucket?: string;
  readonly r2AccessKeyId?: string;
  readonly r2SecretAccessKey?: string;
  /** The control plane's artifacts folder, when this worker shares its disk: where files go without R2. */
  readonly artifactsRoot?: string;
}

/** Where files are published; null unless every R2 setting is there. */
export const r2ConfigOf = (cfg: WorkerRuntimeConfig) =>
  cfg.r2AccountId && cfg.r2Bucket && cfg.r2AccessKeyId && cfg.r2SecretAccessKey
    ? { accountId: cfg.r2AccountId, bucket: cfg.r2Bucket, accessKeyId: cfg.r2AccessKeyId, secretAccessKey: cfg.r2SecretAccessKey }
    : null;
