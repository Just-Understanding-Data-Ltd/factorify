import { describe, expect, it } from "vitest";
import { checkAiSpendPreflight } from "./budget";

describe("spend caps", () => {
  it("enforces the caps and blocks unapproved paid providers", () => {
    const capCfg = {
      perRunMaxMillicents: 25_000,    // $0.25
      perQueueMaxMillicents: 2_500_000, // $25
      dailyUtcMaxMillicents: 5_000_000, // $50
      allowedBilledProviders: ["elevenlabs"],
    };
    expect(
      checkAiSpendPreflight(capCfg, {
        providerId: "fal",
        costKind: "billed",
        estimatedMillicents: 50_000,
        runSpentMillicents: 0,
        queueSpentMillicents: 0,
        dailyUtcSpentMillicents: 0,
      }).trippedCap,
    ).toBe("provider-blocked");

    expect(
      checkAiSpendPreflight(capCfg, {
        providerId: "elevenlabs",
        costKind: "billed",
        estimatedMillicents: 8_000,
        runSpentMillicents: 20_000,
        queueSpentMillicents: 100_000,
        dailyUtcSpentMillicents: 200_000,
      }).trippedCap,
    ).toBe("per-run");

    expect(
      checkAiSpendPreflight(capCfg, {
        providerId: "elevenlabs",
        costKind: "billed",
        estimatedMillicents: 8_000,
        runSpentMillicents: 0,
        queueSpentMillicents: 100_000,
        dailyUtcSpentMillicents: 200_000,
      }).allowed,
    ).toBe(true);
  });
});
