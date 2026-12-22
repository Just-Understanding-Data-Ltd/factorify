/** Making images, video and audio for a run's steps, with the providers this worker has keys for. */
import { buildR2SignedRequest, type ClaimSpendLimits, isRetryableStatus, paidCallRefusal } from "@factorify/application/control-plane/worker";
import { callProvider, mediaCapability, type MediaProvider, MediaProviderError } from "@factorify/media-core";
import { makeMedia, type MediaFailure } from "@factorify/media-core/node";
import { elevenLabs } from "@factorify/media-elevenlabs";
import { StepError, type StepNotes, type StepTools } from "@factorify/sdk";
import { type Feedback, noteName } from "@factorify/sdk/protocol";
import { Effect, Redacted, type Schema } from "effect";
import type { ClaimedRun, ControlPlaneClient } from "./client";
import type { WorkerRuntimeConfig } from "./runtime-config";
import type { SpendLedger } from "./spend-ledger";

/** The providers whose key is in this environment. */
export const mediaFromEnv = (env: Readonly<Record<string, string | undefined>>): ReadonlyArray<MediaProvider> => {
  const elevenLabsKey = env["ELEVENLABS_API_KEY"]?.trim();
  return elevenLabsKey ? [elevenLabs({ apiKey: Redacted.make(elevenLabsKey) })] : [];
};

/** What the worker registers, so that a run which needs a provider goes to a worker that has it. */
export const mediaCapabilities = (media: ReadonlyArray<MediaProvider> = []): ReadonlyArray<string> => media.map(({ id }) => mediaCapability(id));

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

const unreadable = (message: string, retryable = false) =>
  new MediaProviderError({ signature: "reference_unreadable", message, retryable, charged: "no" });

/** Reads a file that an earlier step published: from R2, or from the control plane when its `file://` address leads nowhere here. */
const readPublished =
  ({ runtime, run, client }: { readonly runtime: WorkerRuntimeConfig; readonly run: ClaimedRun; readonly client: ControlPlaneClient }) =>
  (uri: string): Effect.Effect<Uint8Array, MediaProviderError> => {
    if (uri.startsWith("file://")) {
      return client.readPublishedFile({ runId: run.id, attempt: run.attempts, uri }).pipe(
        Effect.mapError(({ status, message }) => unreadable(`This worker cannot read ${uri}: ${message}`, isRetryableStatus(status))),
      );
    }
    const cfg = runtime.r2;
    const prefix = `r2://${cfg?.bucket}/`;
    if (cfg === undefined || !uri.startsWith(prefix)) return unreadable(`This worker cannot read ${uri}`);
    return Effect.suspend(() => callProvider({ provider: "r2", ...buildR2SignedRequest({ cfg, method: "GET", key: uri.slice(prefix.length) }) })).pipe(
      Effect.map(({ bytes }) => bytes),
    );
  };

/** What a step was sent back with, which makes the same request a new job. A failed step tried again says nothing new, and may still collect the one it paid for. */
const whyAgain = ({ note, tags = [], data = {}, previous }: Feedback): Schema.Json | undefined => {
  const more = tags.length > 0 || Object.keys(data).length > 0 ? [{ tags, data }] : [];
  return note !== "" || previous !== undefined || more.length > 0 ? [note, previous ?? null, ...more] : undefined;
};

/** The tool behind `generate`. */
export const mediaTool = (job: {
  readonly runtime: WorkerRuntimeConfig;
  readonly run: ClaimedRun;
  readonly client: ControlPlaneClient;
  readonly step: string;
  readonly folder: string;
  readonly feedback: Feedback | undefined;
  readonly notes: StepNotes;
  readonly spendLimits: ClaimSpendLimits | undefined;
  readonly ledger: SpendLedger;
  /** A provider had no room: the queues in use take less for a while. */
  readonly onRateLimit: () => void;
}): StepTools["generateMedia"] => {
  const { runtime, run, client, step, folder, feedback, notes, spendLimits, ledger, onRateLimit } = job;
  const make = makeMedia<StepError>({
    providers: runtime.media ?? [],
    readFile: readPublished({ runtime, run, client }),
    step: `${run.id}/${step}`,
    folder,
    because: feedback && whyAgain(feedback),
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
