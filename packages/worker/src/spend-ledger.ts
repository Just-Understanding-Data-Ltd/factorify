import type { ClaimSpendLimits, PaidCallLimits } from "@factorify/application/control-plane/worker";
import { isNote, type StepUsage } from "@factorify/sdk/protocol";
import type { OwedSpend } from "./owed-spend";
import type { Spend } from "./runtime-config";

/**
 * What one attempt's steps have spent, and what they used. Both reach the control plane when the step
 * ends or is stopped; until then they are owed, and the worker must still report them if the attempt ends first.
 */
export const makeSpendLedger = (onOwed: (owed: ReadonlyArray<OwedSpend>) => void = () => undefined) => {
  // The control plane's total can hold a step's cost before the worker hears that it was taken. So what this
  // attempt spent is counted here, and the total only tells what the run had cost besides.
  let besides = 0;
  let settled = 0;
  let spendLimit: PaidCallLimits["spendLimit"];
  const unpriced = new Set<string>();
  let unpricedBefore: ReadonlyArray<string> = [];
  const owed = new Map<string, Omit<OwedSpend, "step">>();
  const stillOwed = (): ReadonlyArray<OwedSpend> => [...owed].flatMap(([step, spend]) => (spend.costMillicents !== 0 || spend.usage ? [{ step, ...spend }] : []));
  const spent = (): number => [...owed.values()].reduce((sum, { costMillicents }) => sum + costMillicents, settled);
  const total = (): number => besides + spent();
  return {
    /** The control plane's own total, what it lets the run spend now, and who was paid before without naming a price, given when a step starts. */
    known: (runSpentMillicents: number, limit?: PaidCallLimits["spendLimit"], paidBefore: ReadonlyArray<string> = []): void => {
      spendLimit = limit;
      unpricedBefore = paidBefore;
      besides = Math.max(besides, runSpentMillicents - spent());
    },
    /** This provider was paid for something, and did not say how much. */
    namedNoPrice: (providerId: string): void => void unpriced.add(providerId),
    add: (step: string, { costMillicents = 0, providerId }: Spend): void => {
      const before = owed.get(step);
      owed.set(step, { ...before, costMillicents: (before?.costMillicents ?? 0) + costMillicents, providerId: providerId ?? before?.providerId });
      onOwed(stillOwed());
    },
    /** An answer or a program of the step has ended, and this is what it used. No limit counts it. */
    used: (step: string, usage: StepUsage): void => {
      const before = owed.get(step) ?? { costMillicents: 0 };
      owed.set(step, { ...before, usage: [...(before.usage ?? []), usage] });
      onOwed(stillOwed());
    },
    /** What the step used that the control plane has not been told, in the order it ended. */
    usageOf: (step: string): ReadonlyArray<StepUsage> | undefined => owed.get(step)?.usage,
    /**
     * The control plane could not be told what the step cost in all, so that is what is owed. Less than nothing takes
     * back part of an estimate, and only the note that could not be saved does that: the next try saves it.
     */
    owe: (step: string, { costMillicents = 0, providerId }: Spend): void => {
      if (costMillicents <= 0) return;
      const usage = owed.get(step)?.usage;
      owed.set(step, { costMillicents, providerId, ...(usage ? { usage } : {}) });
      onOwed(stillOwed());
    },
    /** The control plane has been told that the step cost this, and what it used. */
    settle: (step: string, costMillicents = 0): void => {
      settled += costMillicents;
      const before = owed.get(step);
      if (before === undefined) return;
      const { usage: _told, ...cost } = before;
      // A step that was stopped as its answer came may not have heard yet what that cost, and said nothing of it.
      // For a note only an estimate is held, and that goes with what the job did cost.
      if (costMillicents === 0 && cost.costMillicents !== 0 && !isNote(step)) owed.set(step, cost);
      else owed.delete(step);
      onOwed(stillOwed());
    },
    total,
    /** What the next paid call is checked against. A queue's cap holds also when the claim named no limits. */
    limits: (claimed: ClaimSpendLimits | undefined): PaidCallLimits | undefined =>
      claimed === undefined && spendLimit === undefined
        ? undefined
        : { perRunMaxMillicents: null, allowedBilledProviders: [], ...claimed, runSpentMillicents: total(), spendLimit, unpriced: new Set([...unpriced, ...unpricedBefore]) },
    owed: stillOwed,
  };
};

export type SpendLedger = ReturnType<typeof makeSpendLedger>;
