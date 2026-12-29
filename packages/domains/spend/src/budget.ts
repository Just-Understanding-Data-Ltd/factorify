import type { ClaimSpendLimits } from "./api";

/** What a paid call is checked against: what the claim said, and what the worker has heard since. */
export interface PaidCallLimits extends ClaimSpendLimits {
  /** The cap that left the run the least when it last started a step, and what the run may have cost in all to stay within it. */
  readonly spendLimit?: { readonly cap: "per-run" | "daily" | "queue" | WorkspaceCap; readonly millicents: number } | undefined;
  /** The providers that a key has paid, in this attempt or in what a cap counts besides, and that named no price. */
  readonly unpriced?: ReadonlySet<string> | undefined;
}

/** The caps of a workspace's budget: what one run of it may cost, and what all of them may in a month. */
type WorkspaceCap = "workspace-run" | "workspace-month";

/** Whether a paid call was refused by the budget of its run's workspace. */
export const isWorkspaceCap = (cap: string): boolean => cap === "workspace-run" || cap === "workspace-month";

interface PaidCallRefusal {
  readonly trippedCap: "provider-blocked" | "unpriced" | "per-run" | "daily" | "queue" | WorkspaceCap;
  readonly reason: string;
}

/** What stops a run from making a paid call, or undefined when nothing does. */
export const checkPaidCall = (
  limits: PaidCallLimits,
  call: { readonly providerId: string; readonly estimatedMillicents: number },
): PaidCallRefusal | undefined => {
  if (call.estimatedMillicents <= 0) return undefined;
  const { perRunMaxMillicents, allowedBilledProviders, spendLimit, unpriced } = limits;
  if (allowedBilledProviders.length > 0 && !allowedBilledProviders.includes(call.providerId)) {
    return {
      trippedCap: "provider-blocked",
      reason: `Paid provider "${call.providerId}" is not in allowedBilledProviders [${allowedBilledProviders.join(", ")}]`,
    };
  }
  if (unpriced?.has(call.providerId) && (perRunMaxMillicents !== null || spendLimit !== undefined)) {
    return {
      trippedCap: "unpriced",
      reason: `The provider "${call.providerId}" does not say what its work costs, so the spend limit cannot be kept. Take the limit off, or use a provider that names a price`,
    };
  }
  const total = limits.runSpentMillicents + call.estimatedMillicents;
  // First, because it is for good: tomorrow does not help a run that has reached its own cap.
  if (perRunMaxMillicents !== null && total > perRunMaxMillicents) {
    return { trippedCap: "per-run", reason: `Run AI spend cap exceeded (${total} > ${perRunMaxMillicents} millicents)` };
  }
  if (spendLimit === undefined || total <= spendLimit.millicents) return undefined;
  const { cap, millicents } = spendLimit;
  if (cap === "workspace-run" || cap === "workspace-month") {
    const which = cap === "workspace-run" ? "what one run of its workspace may cost" : "the monthly budget of its workspace";
    return {
      trippedCap: cap,
      reason: `This call would take the run past ${which}: with it the run would have cost ${total} millicents, and it may cost ${millicents}. Raise the budget and resume the run to go on`,
    };
  }
  const reason =
    cap === "per-run"
      ? `Run AI spend cap exceeded (${total} > ${millicents} millicents)`
      : `${cap === "daily" ? "Today's spend cap" : "Today's spend cap of the queue"} does not leave enough for this call: with it the run would have cost ${total} millicents, and it may cost ${millicents} today`;
  return { trippedCap: cap, reason };
};
