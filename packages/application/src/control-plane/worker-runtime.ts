/**
 * The studio worker's runtime policy (INV-DISPATCH-012 to 018), as pure functions the worker in
 * apps/studio-worker calls. The worker keeps no policy of its own: which control-plane failures it
 * retries, when it renews a lease, how long it may take to stop, when it may spawn an agent, what it
 * reports for an aborted attempt, where an attempt's agent workspace lives and which operator turn
 * is pending are all decided here.
 */
import { join } from "node:path";
import { isSafeRunId } from "@tx-agent-kit/factory-runs";
import { checkAiSpendPreflight } from "@tx-agent-kit/spend";
import { Option, Schema } from "effect";

const decodeAttachments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));

const hasAttachments = (attachmentsJson: string): boolean =>
  Option.match(decodeAttachments(attachmentsJson), { onNone: () => false, onSome: (items) => items.length > 0 });

/**
 * The operator turn a claimed run is waiting on: its latest message, when that is a user turn
 * with text or attachments. An attachment-only turn is pending too, so the worker executes it
 * instead of running the render pipeline and reporting the stage passed.
 */
export const pendingOperatorTurn = <M extends { readonly role: string; readonly content_text: string; readonly attachments_json: string }>(
  agentThread: ReadonlyArray<M>,
): M | undefined => {
  const latest = agentThread.at(-1);
  if (latest === undefined || latest.role !== "user") return undefined;
  return latest.content_text.trim().length > 0 || hasAttachments(latest.attachments_json) ? latest : undefined;
};

/**
 * Spawns an attempt's agent process only if its abort signal has not fired, and ties a later
 * abort to stopping it. The check, the spawn and the listener run in one synchronous step, so no
 * abort can land between them: an abort before the spawn means nothing starts (the caller reports
 * the attempt as lease lost), and an abort after it always reaches the process. Call release once
 * the process has ended.
 */
export const spawnUnlessAborted = <P>(
  signal: AbortSignal | undefined,
  spawn: () => P,
  stop: (process: P) => void,
): { readonly process: P; readonly release: () => void } | undefined => {
  if (signal?.aborted) return undefined;
  const process = spawn();
  const onAbort = () => stop(process);
  signal?.addEventListener("abort", onAbort, { once: true });
  return { process, release: () => signal?.removeEventListener("abort", onAbort) };
};

/**
 * Whether a failed control-plane call is worth repeating: a network error (no status), 408, 425,
 * 429 or any 5xx. Every other 4xx is the control plane's final answer and stops the worker at once.
 */
export const isRetryableStatus = (status: number | undefined): boolean =>
  status === undefined || status === 408 || status === 425 || status === 429 || status >= 500;

/**
 * Delay before the next lease renewal: the configured interval, but never more than a third of
 * the TTL the control plane last granted, so two renewals can fail before the lease lapses.
 */
export const nextRenewDelayMs = (configuredIntervalMs: number, grantedTtlSec: number | undefined): number =>
  grantedTtlSec === undefined ? configuredIntervalMs : Math.min(configuredIntervalMs, (grantedTtlSec * 1_000) / 3);

/** launchd sends SIGKILL this long after SIGTERM unless the plist sets ExitTimeOut. */
export const LAUNCHD_STOP_TIMEOUT_MS = 20_000;

/** An aborted agent CLI gets SIGTERM, then SIGKILL this long after if it is still running. */
export const AGENT_KILL_GRACE_MS = 5_000;

const STOP_MARGIN_MS = 1_000;
const STOP_CALL_TIMEOUT_MS = 2_000;

export interface ShutdownBudget {
  /** Request timeout for telling the control plane the worker is draining. */
  readonly drainTimeoutMs: number;
  /** How long in-flight jobs may finish before they are aborted. */
  readonly graceMs: number;
  /** How long aborted jobs get to end, long enough for the SIGKILL escalation. */
  readonly abortWaitMs: number;
  /** Request timeout for deregistering, which releases the worker's leases. */
  readonly deregisterTimeoutMs: number;
}

/**
 * How stop() spends the service manager's stop timeout. Every part is bounded and their sum plus
 * a one second margin stays within the timeout: the abort wait and the two control-plane calls are
 * funded first, and the grace period gets what is left (or less, if a shorter one is asked for).
 */
export const shutdownBudget = (requestedGraceMs: number | undefined, stopTimeoutMs = LAUNCHD_STOP_TIMEOUT_MS): ShutdownBudget => {
  let remaining = Math.max(0, stopTimeoutMs - STOP_MARGIN_MS);
  const take = (wantedMs: number): number => {
    const granted = Math.max(0, Math.min(wantedMs, remaining));
    remaining -= granted;
    return granted;
  };
  const abortWaitMs = take(AGENT_KILL_GRACE_MS + 1_000);
  const deregisterTimeoutMs = take(STOP_CALL_TIMEOUT_MS);
  const drainTimeoutMs = take(STOP_CALL_TIMEOUT_MS);
  const graceMs = take(requestedGraceMs ?? remaining);
  return { drainTimeoutMs, graceMs, abortWaitMs, deregisterTimeoutMs };
};

const SPEND_REFUSED_PREFIX = "spend_refused:";

/** Why the worker aborted an attempt. */
export type AttemptAbortReason = "lease_lost" | "cancel_requested" | "shutdown";

/**
 * Whether a renew reply ends the attempt: a refused renewal means the lease is lost, and
 * cancelRequested means the run's cancellation was requested, so the stage stops and the worker
 * reports the cancellation.
 */
export const leaseRenewalAbort = (reply: {
  readonly renewed: boolean;
  readonly cancelRequested?: boolean;
}): AttemptAbortReason | undefined =>
  !reply.renewed ? "lease_lost" : reply.cancelRequested === true ? "cancel_requested" : undefined;

const ABORT_SIGNATURE: Record<AttemptAbortReason, { readonly errorSignature: string; readonly errorMessage: string }> = {
  lease_lost: {
    errorSignature: "lease_lost",
    errorMessage: "Attempt aborted after it incurred cost: this attempt no longer holds the run's lease",
  },
  cancel_requested: {
    errorSignature: "cancel_requested",
    errorMessage: "Attempt stopped: the run's cancellation was requested",
  },
  shutdown: {
    errorSignature: "worker_shutdown",
    errorMessage: "Attempt aborted after it incurred cost: the worker was stopped",
  },
};

/**
 * What a failed completion says about the run. "stage": the work itself failed. "aborted": the
 * attempt was stopped from outside (a lost lease, a worker restart, a cancellation).
 * "spend-refused": the operator's spend limits refused a paid call.
 */
export const completionFailureKind = (errorSignature: string | undefined): "stage" | "aborted" | "spend-refused" =>
  errorSignature?.startsWith(SPEND_REFUSED_PREFIX)
    ? "spend-refused"
    : Object.values(ABORT_SIGNATURE).some((abort) => abort.errorSignature === errorSignature)
      ? "aborted"
      : "stage";

/** The completion the worker sends for an attempt it aborted. */
export interface AbortedAttemptReport {
  readonly runId: string;
  readonly attempt: number;
  readonly stageId: string;
  readonly stageKind?: string;
  readonly ok: false;
  /** Set for a lost lease or a shutdown: the stage did not fail, so the run must not be failed. */
  readonly retryable?: true;
  readonly durationMs: number;
  readonly costMillicents?: number;
  readonly providerId?: string;
  readonly errorSignature: string;
  readonly errorMessage: string;
}

/**
 * What an aborted attempt still owes the control plane: one completion carrying the spend it
 * incurred and its attempt number, so the lost-lease conflict records that spend once. The worker
 * treats the conflict it expects as final. A cancelled attempt always reports, so the control
 * plane learns the stage stopped. Otherwise nothing is reported for an attempt that spent
 * nothing. A lost lease or a shutdown is not a stage failure, so its report is retryable: should
 * the control plane still hold the lease (a deregister that failed), the run is requeued, not failed.
 */
export const abortedAttemptReport = (
  attempt: { readonly runId: string; readonly attempt: number },
  outcome: {
    readonly stageId: string;
    readonly stageKind?: string;
    readonly durationMs: number;
    readonly costMillicents?: number;
    readonly providerId?: string;
  },
  reason: AttemptAbortReason,
): AbortedAttemptReport | undefined => {
  const spent = outcome.costMillicents !== undefined && outcome.costMillicents > 0;
  if (!spent && reason !== "cancel_requested") return undefined;
  return {
    runId: attempt.runId,
    attempt: attempt.attempt,
    stageId: outcome.stageId,
    ...(outcome.stageKind !== undefined ? { stageKind: outcome.stageKind } : {}),
    ok: false,
    ...(reason === "cancel_requested" ? {} : { retryable: true }),
    durationMs: outcome.durationMs,
    ...(spent ? { costMillicents: outcome.costMillicents } : {}),
    ...(outcome.providerId !== undefined ? { providerId: outcome.providerId } : {}),
    ...ABORT_SIGNATURE[reason],
  };
};

/** The spend limits a claim carries while [spend] enforced = true; absent when nothing is enforced. */
export interface ClaimSpendLimits {
  /** [spend] per_run_max_millicents; null for no cap. */
  readonly perRunMaxMillicents: number | null;
  /** [spend] allowed_billed_providers; empty allows every provider. */
  readonly allowedBilledProviders: ReadonlyArray<string>;
  /** What the run had already cost, over every earlier attempt, when it was claimed. */
  readonly runSpentMillicents: number;
}

/**
 * Why a worker must not make a paid provider call, or undefined when it may. Checked before the
 * call: the ledger only learns of the cost afterwards, when the money is gone. The daily cap is
 * enforced by the claim itself. A refusal is not retryable, since the run's spend never goes down.
 */
export const paidCallRefusal = (
  limits: ClaimSpendLimits | undefined,
  call: { readonly providerId: string; readonly estimatedMillicents: number },
): { readonly errorSignature: string; readonly errorMessage: string } | undefined => {
  if (limits === undefined) return undefined;
  const checked = checkAiSpendPreflight(
    {
      enforced: true,
      perRunMaxMillicents: limits.perRunMaxMillicents,
      perQueueMaxMillicents: null,
      dailyUtcMaxMillicents: null,
      allowedBilledProviders: limits.allowedBilledProviders,
    },
    {
      providerId: call.providerId,
      costKind: "billed",
      estimatedMillicents: call.estimatedMillicents,
      runSpentMillicents: limits.runSpentMillicents,
      queueSpentMillicents: 0,
      dailyUtcSpentMillicents: 0,
    },
  );
  return checked.allowed
    ? undefined
    : { errorSignature: `${SPEND_REFUSED_PREFIX}${checked.trippedCap}`, errorMessage: checked.reason ?? "Paid call refused by the spend limits" };
};

/**
 * The agent workspace for one attempt of a run: <root>/<runId>/attempt-<n>. Two attempts of a run
 * never share a folder, so an attempt that lost its lease cannot write into its replacement's.
 * An unsafe run id ("..", a path separator) gets no workspace.
 */
export const agentWorkspacePath = (root: string, runId: string, attempt: number): string | undefined =>
  isSafeRunId(runId) ? join(root, runId, `attempt-${attempt}`) : undefined;

/**
 * The folder a planned run's stages work in on this host: <root>/<runId>/stages. Every stage and
 * attempt of the run shares it, so a later stage finds the files an earlier one wrote and a retried
 * stage can pick up what it had finished. An unsafe run id gets no folder.
 */
export const stageFolderPath = (root: string, runId: string): string | undefined =>
  isSafeRunId(runId) ? join(root, runId, "stages") : undefined;
