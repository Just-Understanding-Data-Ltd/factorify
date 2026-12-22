/** Making images, video and audio for a run's steps, with the providers this worker has keys for. */
import { buildR2SignedRequest, type ClaimSpendLimits, paidCallRefusal } from "@tx-agent-kit/application/control-plane/worker";
import { callProvider, mediaCapability, type MediaProvider, MediaProviderError } from "@tx-agent-kit/media-core";
import { makeMedia, type MediaFailure } from "@tx-agent-kit/media-core/node";
import { elevenLabs } from "@tx-agent-kit/media-elevenlabs";
import { StepError, type StepNotes, type StepTools } from "@tx-agent-kit/sdk";
import { noteName, type OpenRun } from "@tx-agent-kit/sdk/protocol";
import { Effect, Redacted } from "effect";
import { r2ConfigOf, type WorkerRuntimeConfig } from "./executors";
import type { SpendLedger } from "./spend-ledger";

export interface MediaOptions {
  readonly elevenLabsApiKey?: string | undefined;
  /** Providers besides those this worker is given a key for. */
  readonly media?: ReadonlyArray<MediaProvider> | undefined;
}

export const mediaProviders = ({ elevenLabsApiKey, media = [] }: MediaOptions): ReadonlyArray<MediaProvider> => [
  ...(elevenLabsApiKey ? [elevenLabs({ apiKey: Redacted.make(elevenLabsApiKey) })] : []),
  ...media,
];

/** What the worker registers, so that a run which needs a provider goes to a worker that has it. */
export const mediaCapabilities = (options: MediaOptions): ReadonlyArray<string> => mediaProviders(options).map(({ id }) => mediaCapability(id));

const asStepError = (error: MediaFailure | StepError): StepError => {
  switch (error._tag) {
    case "StepError":
      return error;
    case "MediaUnavailable":
      return new StepError({ signature: error.signature, message: error.message, needs: [mediaCapability(error.provider)] });
    case "MediaRefused":
      return new StepError({ signature: error.signature, message: error.message });
    case "MediaProviderError":
      return new StepError({ signature: error.signature, message: error.message, retryable: error.retryable });
  }
};

/** Reads a file that an earlier step published to R2. */
const readFromR2 =
  (runtime: WorkerRuntimeConfig) =>
  (uri: string): Effect.Effect<Uint8Array, MediaProviderError> => {
    const cfg = r2ConfigOf(runtime);
    const prefix = `r2://${cfg?.bucket}/`;
    if (cfg === null || !uri.startsWith(prefix)) {
      return new MediaProviderError({ signature: "reference_unreadable", message: `This worker cannot read ${uri}`, retryable: false, charged: "no" });
    }
    return Effect.suspend(() => callProvider({ provider: "r2", ...buildR2SignedRequest({ cfg, method: "GET", key: uri.slice(prefix.length) }) })).pipe(
      Effect.map(({ bytes }) => bytes),
    );
  };

/** The tool behind `generate`. */
export const mediaTool = (job: {
  readonly runtime: WorkerRuntimeConfig;
  readonly runId: string;
  readonly step: string;
  readonly folder: string;
  readonly feedback: OpenRun["feedback"];
  readonly notes: StepNotes;
  readonly spendLimits: ClaimSpendLimits | undefined;
  readonly ledger: SpendLedger;
  /** A provider had no room: the lanes in use take less for a while. */
  readonly onRateLimit: () => void;
}): StepTools["generateMedia"] => {
  const { runtime, runId, step, folder, feedback, notes, spendLimits, ledger, onRateLimit } = job;
  const make = makeMedia<StepError>({
    providers: mediaProviders(runtime),
    readFile: readFromR2(runtime),
    step: `${runId}/${step}`,
    folder,
    // A failed step tried again says nothing new, and may still collect the job it paid for.
    because: feedback && (feedback.note !== "" || feedback.previous !== undefined) ? [feedback.note, feedback.previous ?? null] : undefined,
    notes,
    hold: ({ key, providerId, estimatedMillicents }) =>
      Effect.suspend(() => {
        const limits = spendLimits && { ...spendLimits, runSpentMillicents: ledger.total() };
        const refusal = paidCallRefusal(limits, { providerId, estimatedMillicents });
        if (refusal) return new StepError({ signature: refusal.errorSignature, message: refusal.errorMessage });
        // Counted until the note is saved with the real cost, so that calls made at once cannot pass the limit together.
        ledger.add(noteName(step, key), { costMillicents: estimatedMillicents, providerId });
        return Effect.void;
      }),
    release: (key) => Effect.sync(() => ledger.settle(noteName(step, key))),
  });
  return (request, waiting) =>
    make(request, waiting).pipe(
      Effect.mapError(asStepError),
      Effect.tapError(({ signature }) => (signature.startsWith("provider_rate_limit_") ? Effect.sync(onRateLimit) : Effect.void)),
    );
};
