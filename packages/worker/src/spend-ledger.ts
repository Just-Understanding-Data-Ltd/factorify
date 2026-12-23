import type { OwedSpend } from "./owed-spend";
import type { Spend } from "./runtime-config";

/**
 * What one attempt's steps have spent. Each step's cost reaches the control plane when the step
 * ends or is stopped; until then it is owed, and the worker must still report it if the attempt ends first.
 */
export const makeSpendLedger = (onOwed: (owed: ReadonlyArray<OwedSpend>) => void = () => undefined) => {
  /** The run's cost as far as the control plane has told, or been told. */
  let reported = 0;
  const owed = new Map<string, { readonly costMillicents: number; readonly providerId?: string | undefined }>();
  const stillOwed = (): ReadonlyArray<OwedSpend> => [...owed].flatMap(([step, spend]) => (spend.costMillicents !== 0 ? [{ step, ...spend }] : []));
  return {
    /** The control plane's own total, given when a step starts. */
    known: (runSpentMillicents: number): void => {
      reported = Math.max(reported, runSpentMillicents);
    },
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
      reported += costMillicents;
      if (owed.delete(step)) onOwed(stillOwed());
    },
    total: (): number => [...owed.values()].reduce((sum, { costMillicents }) => sum + costMillicents, reported),
    owed: stillOwed,
  };
};

export type SpendLedger = ReturnType<typeof makeSpendLedger>;
