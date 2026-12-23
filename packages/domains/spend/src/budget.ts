import type { ClaimSpendLimits } from "./api";

export interface PaidCallRefusal {
  readonly trippedCap: "provider-blocked" | "per-run";
  readonly reason: string;
}

/** What stops a run from making a paid call, or undefined when nothing does. The claim holds the caps of a queue and of a day. */
export const checkPaidCall = (
  limits: ClaimSpendLimits,
  call: { readonly providerId: string; readonly estimatedMillicents: number },
): PaidCallRefusal | undefined => {
  if (call.estimatedMillicents <= 0) return undefined;
  const { perRunMaxMillicents, allowedBilledProviders } = limits;
  if (allowedBilledProviders.length > 0 && !allowedBilledProviders.includes(call.providerId)) {
    return {
      trippedCap: "provider-blocked",
      reason: `Paid provider "${call.providerId}" is not in allowedBilledProviders [${allowedBilledProviders.join(", ")}]`,
    };
  }
  const total = limits.runSpentMillicents + call.estimatedMillicents;
  if (perRunMaxMillicents !== null && total > perRunMaxMillicents) {
    return { trippedCap: "per-run", reason: `Run AI spend cap exceeded (${total} > ${perRunMaxMillicents} millicents)` };
  }
  return undefined;
};
