/** What the parts of a worker share: where files go, who makes media, and how an attempt ended. */
import type { R2S3Config } from "@factorify/application/control-plane/worker";
import type { MediaProvider } from "@factorify/media-core";

/** What a piece of work cost, and who is to be paid. */
export interface Spend {
  readonly costMillicents?: number | undefined;
  readonly providerId?: string | undefined;
}

/** Why an attempt gives its run back, or what one of its steps had spent. */
export interface ExecutionOutcome {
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
  readonly media?: ReadonlyArray<MediaProvider> | undefined;
  /** Where files are published, when this worker has its own way into R2. */
  readonly r2?: R2S3Config | undefined;
  /** The control plane's artifacts folder, when this worker shares its disk: where files go without R2. */
  readonly artifactsRoot?: string | undefined;
}
