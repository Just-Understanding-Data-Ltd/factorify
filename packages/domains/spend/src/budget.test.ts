import { expect, it } from "vitest";
import { checkPaidCall, isWorkspaceCap } from "./budget";

const limits = { perRunMaxMillicents: 25_000, allowedBilledProviders: ["elevenlabs"], runSpentMillicents: 20_000 };

it("stops a paid call to a provider that is not allowed, and one that would pass the cap of the run", () => {
  expect(checkPaidCall(limits, { providerId: "fal", estimatedMillicents: 50_000 })).toEqual({
    trippedCap: "provider-blocked",
    reason: 'Paid provider "fal" is not in allowedBilledProviders [elevenlabs]',
  });
  expect(checkPaidCall(limits, { providerId: "elevenlabs", estimatedMillicents: 5_001 })).toEqual({
    trippedCap: "per-run",
    reason: "Run AI spend cap exceeded (25001 > 25000 millicents)",
  });
  expect(checkPaidCall(limits, { providerId: "elevenlabs", estimatedMillicents: 5_000 })).toBeUndefined();
});

// @spec INV-DISPATCH-031
it("stops one that would pass what is left of the day, and names the run's own cap when that is passed too", () => {
  const today = (cap: "per-run" | "daily" | "queue", estimatedMillicents: number) =>
    checkPaidCall({ ...limits, spendLimit: { cap, millicents: 21_000 } }, { providerId: "elevenlabs", estimatedMillicents })?.trippedCap;
  expect(today("daily", 1_000)).toBeUndefined();
  expect((["daily", "queue", "per-run"] as const).map((cap) => today(cap, 1_001))).toEqual(["daily", "queue", "per-run"]);
  expect(today("daily", 5_001)).toBe("per-run");
});

// @spec INV-DISPATCH-073
it("stops one to a provider that named no price, for as long as there is a cap to keep", () => {
  const next = (over: Partial<Parameters<typeof checkPaidCall>[0]>, providerId = "codex") =>
    checkPaidCall({ perRunMaxMillicents: null, allowedBilledProviders: [], runSpentMillicents: 0, unpriced: new Set(["codex"]), ...over }, { providerId, estimatedMillicents: 1 })?.trippedCap;
  expect(next({})).toBeUndefined();
  expect(next({ perRunMaxMillicents: 100 })).toBe("unpriced");
  expect(next({ perRunMaxMillicents: 100 }, "claude")).toBeUndefined();
  // Tomorrow does not help, so it is not told to wait for it.
  expect(next({ spendLimit: { cap: "daily", millicents: 0 } })).toBe("unpriced");
});

it("lets a free call through, any provider when none are listed, and any cost without a cap", () => {
  expect(checkPaidCall(limits, { providerId: "fal", estimatedMillicents: 0 })).toBeUndefined();
  expect(checkPaidCall({ ...limits, perRunMaxMillicents: null, allowedBilledProviders: [] }, { providerId: "fal", estimatedMillicents: 1e9 })).toBeUndefined();
});

// @spec INV-DISPATCH-122
it("stops one that would pass what the budget of the run's workspace leaves, and says which cap it is", () => {
  const left = (cap: "workspace-run" | "workspace-month", estimatedMillicents: number) =>
    checkPaidCall({ perRunMaxMillicents: null, allowedBilledProviders: [], runSpentMillicents: 20_000, spendLimit: { cap, millicents: 21_000 } }, { providerId: "fal", estimatedMillicents });
  expect(left("workspace-run", 1_000)).toBeUndefined();
  expect(left("workspace-run", 1_001)).toEqual({
    trippedCap: "workspace-run",
    reason: "This call would take the run past what one run of its workspace may cost: with it the run would have cost 21001 millicents, and it may cost 21000. Raise the budget and resume the run to go on",
  });
  const month = left("workspace-month", 1_001);
  expect([month?.trippedCap, month?.reason]).toEqual(["workspace-month", expect.stringContaining("the monthly budget of its workspace")]);
  // The operator's own cap of a run is named first, as it is for every other cap.
  expect(checkPaidCall({ ...limits, spendLimit: { cap: "workspace-month", millicents: 21_000 } }, { providerId: "elevenlabs", estimatedMillicents: 5_001 })?.trippedCap).toBe("per-run");
  expect(isWorkspaceCap("workspace-run") && isWorkspaceCap("workspace-month")).toBe(true);
  expect(["per-run", "daily", "queue", "unpriced", "provider-blocked"].some(isWorkspaceCap)).toBe(false);
});
