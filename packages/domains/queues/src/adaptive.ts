/**
 * How many runs at once an adaptive queue takes, found as TCP finds how fast it can send: one more after
 * good runs while it was full, and a share of it when the outside says it is too much. Pure rules over
 * what the queue's row holds; control-plane-queues.ts reads and writes the row.
 */

/** Why a limit came down. */
export type CongestionSignal = "rate_limit" | "overload" | "memory" | "timeout" | "unreachable" | "slow";

export interface AdaptiveSettings {
  readonly growAfterRuns: number;
  readonly shrinkFactor: number;
  readonly cooldownSec: number;
}

export interface LimitState {
  readonly minConcurrency: number;
  readonly maxConcurrency: number;
  readonly cwnd: number;
  /** Below this the limit grows with every good run: nothing has said yet that so many are too many. */
  readonly ssthresh: number;
  readonly healthyStreak: number;
  /** The limit stays where it is until then. */
  readonly cooldownUntil: string | null;
  readonly lastSignal: string | null;
}

/** The limit in force. The bounds are applied as it is read, so changing them counts at once. */
export const currentLimit = ({ minConcurrency, maxConcurrency, cwnd }: Pick<LimitState, "minConcurrency" | "maxConcurrency" | "cwnd">): number =>
  Math.min(maxConcurrency, Math.max(1, minConcurrency, cwnd));

/**
 * The outside said it is too much. Runs that were claimed before the limit last came down say nothing about
 * the new one, however late they fail, so one burst of failures brings it down once.
 */
export const applyCongestion = (
  state: LimitState,
  { shrinkFactor, cooldownSec }: AdaptiveSettings,
  signal: CongestionSignal,
  { startedAt, at }: { readonly startedAt: string; readonly at: string },
): LimitState => {
  if (state.cooldownUntil !== null) {
    const cooldownEnd = Date.parse(state.cooldownUntil);
    const lastShrunk = cooldownEnd - cooldownSec * 1000;
    if (Date.parse(at) < cooldownEnd || Date.parse(startedAt) <= lastShrunk) return { ...state, healthyStreak: 0 };
  }
  const reduced = currentLimit({ ...state, cwnd: Math.floor(currentLimit(state) * shrinkFactor) });
  return {
    ...state,
    cwnd: reduced,
    ssthresh: reduced,
    healthyStreak: 0,
    cooldownUntil: new Date(Date.parse(at) + cooldownSec * 1000).toISOString(),
    lastSignal: signal,
  };
};

/** A run went well. `running` counts it too: a queue that was not full has not shown that it can take more. */
export const applyCompletion = (
  state: LimitState,
  { growAfterRuns }: AdaptiveSettings,
  { running, at }: { readonly running: number; readonly at: string },
): LimitState => {
  const limit = currentLimit(state);
  const coolingDown = state.cooldownUntil !== null && Date.parse(at) < Date.parse(state.cooldownUntil);
  if (coolingDown || running < limit || limit >= state.maxConcurrency) return state;
  const healthyStreak = state.healthyStreak + 1;
  return healthyStreak >= (limit < state.ssthresh ? 1 : growAfterRuns)
    ? { ...state, cwnd: limit + 1, healthyStreak: 0 }
    : { ...state, healthyStreak };
};

/** Under a second more than usual says nothing, however small a step usually is. */
const MIN_EXTRA_MS = 1000;

/** Whether steps took `slowStepFactor` times as long as they usually do; 0 never says so. */
export const isSlow = ({ tookMs, usualMs }: { readonly tookMs: number; readonly usualMs: number }, slowStepFactor: number): boolean =>
  slowStepFactor > 0 && usualMs > 0 && tookMs >= usualMs * slowStepFactor && tookMs - usualMs >= MIN_EXTRA_MS;

/** Whole words of a signature, such as `provider_rate_limit_claude`, `elevenlabs_http_503` or an error's name. */
const SIGNATURES: ReadonlyArray<readonly [CongestionSignal, RegExp]> = [
  ["rate_limit", /_(rate_limit(ed)?|too_many_requests|http_429)_/],
  ["overload", /_(overload(ed)?|http_(503|529))_/],
  // 137 is how a shell or container says that the system killed the program, which it does to get memory back.
  ["memory", /_(out_of_memory|oom|enomem|exit_137)_/],
  ["timeout", /_(timeout|timed_out|etimedout|http_(408|504|522|524))_/],
  ["unreachable", /_(unreachable|econnrefused|ehostunreach|enetunreach|http_(502|520|521|523))_/],
];

/** Signatures that say only that something failed. The words of the program or the error have to say why. */
const SAYS_NOTHING = /^(command_exit_\d+|agent_exit_\d+|agent_error_result|failed|defect)$/;

/** Phrases that programs print, not words that a text may hold: work often prints what it was working on. */
const MESSAGES: ReadonlyArray<readonly [CongestionSignal, RegExp]> = [
  ["rate_limit", /\b429 too many requests\b|\b(http|status)( code)?[ :=]+429\b|\brate[ _-]?limit (was |has been )?(exceeded|reached|hit)\b|\brate_limit_(exceeded|error)\b/i],
  ["overload", /\b(503 service unavailable|529 overloaded)\b|\b(http|status)( code)?[ :=]+(503|529)\b|\boverloaded_error\b/i],
  ["memory", /\bENOMEM\b|\bOOMKilled\b|\bheap out of memory\b|\b(CUDA|MPS)( backend)? out of memory\b|\bcannot allocate memory\b/i],
  ["timeout", /\b(ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_\w+_TIMEOUT)\b|\b504 gateway time-?out\b/i],
  ["unreachable", /\b(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\b|\b502 bad gateway\b/i],
];

const matching = (rules: typeof SIGNATURES, text: string): CongestionSignal | undefined => rules.find(([, pattern]) => pattern.test(text))?.[0];

/**
 * Whether a failure says that the outside is overloaded, and how. The signature decides, because workers and
 * factories choose it; the message is read only when the signature says nothing.
 */
export const classifyErrorSignal = (failure: {
  readonly signature?: string | undefined;
  readonly message?: string | undefined;
}): CongestionSignal | undefined => {
  const { signature = "failed", message = "" } = failure;
  const words = `_${signature.replaceAll(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase().replaceAll(/[^a-z\d]+/g, "_")}_`;
  return matching(SIGNATURES, words) ?? (SAYS_NOTHING.test(signature) ? matching(MESSAGES, message) : undefined);
};
