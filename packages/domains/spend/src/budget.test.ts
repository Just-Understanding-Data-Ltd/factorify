import { expect, it } from "vitest";
import { checkPaidCall } from "./budget";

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

it("lets a free call through, any provider when none are listed, and any cost without a cap", () => {
  expect(checkPaidCall(limits, { providerId: "fal", estimatedMillicents: 0 })).toBeUndefined();
  expect(checkPaidCall({ ...limits, perRunMaxMillicents: null, allowedBilledProviders: [] }, { providerId: "fal", estimatedMillicents: 1e9 })).toBeUndefined();
});
