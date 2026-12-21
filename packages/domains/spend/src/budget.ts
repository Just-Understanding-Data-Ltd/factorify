export interface AiSpendCapConfig {
  /** When explicitly false, spend caps are disabled and all preflight checks pass. */
  readonly enforced?: boolean;
  readonly perRunMaxMillicents: number | null;
  readonly perQueueMaxMillicents: number | null;
  readonly dailyUtcMaxMillicents: number | null;
  readonly allowedBilledProviders: ReadonlyArray<string>;
}

export interface SpendPreflightInput {
  readonly providerId: string;
  readonly costKind: "billed" | "subscription-equivalent";
  readonly estimatedMillicents: number;
  readonly runSpentMillicents: number;
  readonly queueSpentMillicents: number;
  readonly dailyUtcSpentMillicents: number;
}

export interface SpendPreflightResult {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly trippedCap: "provider-blocked" | "per-run" | "per-queue" | "daily-utc" | null;
}

export const checkAiSpendPreflight = (
  cfg: AiSpendCapConfig,
  input: SpendPreflightInput,
): SpendPreflightResult => {
  if (cfg.enforced === false) {
    return { allowed: true, reason: null, trippedCap: null };
  }
  if (input.costKind === "subscription-equivalent" || input.estimatedMillicents <= 0) {
    return { allowed: true, reason: null, trippedCap: null };
  }
  if (cfg.allowedBilledProviders.length > 0 && !cfg.allowedBilledProviders.includes(input.providerId)) {
    return {
      allowed: false,
      reason: `Paid provider "${input.providerId}" is not in allowedBilledProviders [${cfg.allowedBilledProviders.join(", ")}]`,
      trippedCap: "provider-blocked",
    };
  }
  if (
    cfg.perRunMaxMillicents !== null &&
    input.runSpentMillicents + input.estimatedMillicents > cfg.perRunMaxMillicents
  ) {
    return {
      allowed: false,
      reason: `Run AI spend cap exceeded (${input.runSpentMillicents + input.estimatedMillicents} > ${cfg.perRunMaxMillicents} millicents)`,
      trippedCap: "per-run",
    };
  }
  if (
    cfg.perQueueMaxMillicents !== null &&
    input.queueSpentMillicents + input.estimatedMillicents > cfg.perQueueMaxMillicents
  ) {
    return {
      allowed: false,
      reason: `Queue AI spend cap exceeded (${input.queueSpentMillicents + input.estimatedMillicents} > ${cfg.perQueueMaxMillicents} millicents)`,
      trippedCap: "per-queue",
    };
  }
  if (
    cfg.dailyUtcMaxMillicents !== null &&
    input.dailyUtcSpentMillicents + input.estimatedMillicents > cfg.dailyUtcMaxMillicents
  ) {
    return {
      allowed: false,
      reason: `Daily UTC AI spend cap exceeded (${input.dailyUtcSpentMillicents + input.estimatedMillicents} > ${cfg.dailyUtcMaxMillicents} millicents)`,
      trippedCap: "daily-utc",
    };
  }
  return { allowed: true, reason: null, trippedCap: null };
};
