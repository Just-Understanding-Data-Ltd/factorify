import type { ClaimSpendLimits, PaidCallLimits } from "@factorify/application/control-plane/worker";
import type { OwedSpend } from "./owed-spend";
import type { Spend } from "./runtime-config";

/**
 * What one attempt's steps have spent. Each step's cost reaches the control plane when the step
 * ends or is stopped; until then it is owed, and the worker must still report it if the attempt ends first.
 */
export const makeSpendLedger = (onOwed: (owed: ReadonlyArray<OwedSpend>) => void = () => undefined) => {
  // What the control plane says the run has cost can hold a step's cost before the worker hears that it was taken.
  // So the two figures are kept apart, and the higher one counts.
  let told = 0;
  let atStart: number | undefined;
  let settled = 0;
  let spendLimit: PaidCallLimits["spendLimit"];
  const unpriced = new Set<string>();
  const owed = new Map<string, { readonly costMillicents: number; readonly providerId?: string | undefined }>();
  const stillOwed = (): ReadonlyArray<OwedSpend> => [...owed].flatMap(([step, spend]) => (spend.costMillicents !== 0 ? [{ step, ...spend }] : []));
  const total = (): number => [...owed.values()].reduce((sum, { costMillicents }) => sum + costMillicents, Math.max(told, (atStart ?? 0) + settled));
  return {
    /** The control plane's own total, and what it lets the run spend now, given when a step starts. */
    known: (runSpentMillicents: number, limit?: PaidCallLimits["spendLimit"]): void => {
      spendLimit = limit;
      atStart ??= runSpentMillicents;
      told = Math.max(told, runSpentMillicents);
    },
    /** This provider was paid for something, and did not say how much. */
    namedNoPrice: (providerId: string): void => void unpriced.add(providerId),
    add: (step: string, { costMillicents = 0, providerId }: Spend): void => {
      const before = owed.get(step);
      owed.set(step, { costMillicents: (before?.costMillicents ?? 0) + costMillicents, providerId: providerId ?? before?.providerId });
      onOwed(stillOwed());
    },
    /** The control plane could not be told what the step cost in all, so that is what is owed. */
    owe: (step: string, { costMillicents = 0, providerId }: Spend): void => {
      if (costMillicents === 0) return;
      owed.set(step, { costMillicents, providerId });
      onOwed(stillOwed());
    },
    /** The control plane has been told that the step cost this. */
    settle: (step: string, costMillicents = 0): void => {
      settled += costMillicents;
      if (owed.delete(step)) onOwed(stillOwed());
    },
    total,
    /** What the next paid call is checked against. A queue's cap holds also when the claim named no limits. */
    limits: (claimed: ClaimSpendLimits | undefined): PaidCallLimits | undefined =>
      claimed === undefined && spendLimit === undefined
        ? undefined
        : { perRunMaxMillicents: null, allowedBilledProviders: [], ...claimed, runSpentMillicents: total(), spendLimit, unpriced },
    owed: stillOwed,
  };
};

export type SpendLedger = ReturnType<typeof makeSpendLedger>;
