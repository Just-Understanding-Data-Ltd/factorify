/** What an adapter for a provider implements. Checking, paying, remembering and saving files is not its work. */
import { type Effect, Schema } from "effect";
import type { AnyMediaModel } from "./model";
import type { MediaRequest, ReferenceFile } from "./request";

/** How the failure is called of an agent or a media provider that has no room now, as when a usage limit is reached. Its id follows. */
export const NO_ROOM = "provider_rate_limit_";
export const rateLimitSignature = (providerId: string): string => `${NO_ROOM}${providerId}`;
export const isRateLimitSignature = (signature: string): boolean => signature.startsWith(NO_ROOM);

/** A provider did not do what it was asked. The message never holds the key. */
export class MediaProviderError extends Schema.TaggedError<MediaProviderError>()("MediaProviderError", {
  /** Short and stable, for grouping. `rateLimitSignature` when it has no room now. */
  signature: Schema.String,
  message: Schema.String,
  /** The same request may succeed later. */
  retryable: Schema.Boolean,
  /** `maybe` when the provider may have done the work although no answer came. It then counts as spent. */
  charged: Schema.Literals(["no", "maybe"]),
}) {}

export type MediaMimeType = "image/png" | "image/jpeg" | "image/webp" | "video/mp4" | "video/webm" | "audio/mpeg" | "audio/wav";

export interface MediaOutput {
  readonly content:
    | { readonly bytes: Uint8Array }
    /** Where the file can be fetched. Headers are sent along and never logged. */
    | { readonly url: string; readonly headers?: Readonly<Record<string, string>> };
  readonly mimeType: MediaMimeType;
  readonly requestId?: string;
  /** What the provider says it cost; leave it out when it does not say. */
  readonly costMillicents?: number;
}

export interface MediaJob {
  /** The model's id at the provider. */
  readonly modelId: string;
  /** Already checked against the model. */
  readonly request: MediaRequest;
  /** The same when this very job is sent again, and new for each new job. Pass it on if the provider takes one. */
  readonly idempotencyKey: string;
  /** Reads a reference, for a provider that wants the bytes. */
  readonly read: (reference: ReferenceFile) => Effect.Effect<Uint8Array, MediaProviderError>;
}

export interface SubmittedJob {
  readonly modelId: string;
  readonly requestId: string;
  readonly request: MediaRequest;
}

export type JobProgress =
  | { readonly state: "running"; /** When to look again, if the provider says. */ readonly lookAgainMs?: number }
  | { readonly state: "done" }
  /** The provider gave up on the job, or no longer knows it. */
  | {
      readonly state: "failed";
      readonly message: string;
      /** A new job with the same request may succeed. */
      readonly retryable: boolean;
      /** 0 when a failed job is free; leave it out when unknown, and the estimate stands. */
      readonly costMillicents?: number;
    };

interface ProviderBase {
  readonly id: string;
  readonly models: ReadonlyArray<AnyMediaModel>;
}

/**
 * A call that spends money (`generate`, `submit`) is not interrupted, so that its answer is never lost.
 * It must therefore give up by itself: `callProvider` does.
 */
export type MediaProvider =
  /** It answers the request with the file. */
  | (ProviderBase & {
      readonly answers: "at-once";
      readonly generate: (job: MediaJob) => Effect.Effect<MediaOutput, MediaProviderError>;
    })
  /** It answers with an id, and the file comes later. */
  | (ProviderBase & {
      readonly answers: "later";
      readonly submit: (job: MediaJob) => Effect.Effect<{ readonly requestId: string }, MediaProviderError>;
      readonly poll: (job: SubmittedJob) => Effect.Effect<JobProgress, MediaProviderError>;
      readonly collect: (job: SubmittedJob) => Effect.Effect<MediaOutput, MediaProviderError>;
    });
