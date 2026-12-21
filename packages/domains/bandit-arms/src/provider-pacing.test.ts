import { describe, expect, it } from "vitest";
import type { TwoLevelArmState } from "./evaluation-design";
import { computeProviderPacingWeight, selectArmWithProviderPacing } from "./provider-pacing";

const makeArm = (id: string, slug: string, alpha = 10, beta = 10): TwoLevelArmState => ({
  id,
  slug,
  role: "baseline",
  version: 1,
  status: "active",
  alpha,
  beta,
  windowPosts: alpha + beta - 2,
});

describe("Multi-Provider Weekly Quota Bandit Pacing", () => {
  const cfg = {
    enabled: true,
    reserveFloorPct: 5,
    maxBoostMultiplier: 1.8,
    minThrottleMultiplier: 0.25,
  };
  const nowMs = Date.parse("2026-12-21T12:00:00Z");
  const resetIn3Days = "2026-12-24T12:00:00Z";

  it("pauses providers at or below the 5% reserve floor", () => {
    const w = computeProviderPacingWeight(
      { providerId: "gemini", weeklyRemainingPct: 5, weeklyResetAt: resetIn3Days },
      cfg,
      nowMs,
    );
    expect(w.status).toBe("paused_floor");
    expect(w.pacingMultiplier).toBe(0);
  });

  it("boosts under-utilized providers and throttles fast-burning providers", () => {
    const claude = computeProviderPacingWeight(
      { providerId: "claude", weeklyRemainingPct: 85, weeklyResetAt: resetIn3Days },
      cfg,
      nowMs,
    );
    const gemini = computeProviderPacingWeight(
      { providerId: "gemini", weeklyRemainingPct: 14, weeklyResetAt: resetIn3Days },
      cfg,
      nowMs,
    );
    expect(claude.status).toBe("boost_underutilized");
    expect(claude.pacingMultiplier).toBeGreaterThan(1.4);
    expect(gemini.status).toBe("throttle_burning_fast");
    expect(gemini.pacingMultiplier).toBeLessThan(0.5);
  });

  it("routes Thompson bandit runs away from near-floor providers toward surplus providers", () => {
    const arms = [
      makeArm("arm-gemini", "gemini-coder-v1", 12, 8),
      makeArm("arm-claude", "claude-coder-v1", 10, 10),
    ];
    const picked = selectArmWithProviderPacing({
      arms,
      quotas: [
        { providerId: "gemini", weeklyRemainingPct: 4, weeklyResetAt: resetIn3Days },
        { providerId: "claude", weeklyRemainingPct: 75, weeklyResetAt: resetIn3Days },
      ],
      config: cfg,
      seed: 42,
      nowMs,
    });
    expect(picked?.arm.id).toBe("arm-claude");
    expect(picked?.pacingMultiplier).toBeGreaterThan(1);
  });

  // A floor only scaled the arm's score to 0, so with every candidate's provider at its reserve
  // floor the first arm still won (score 0) and the route spent the reserve anyway.
  it("never picks an arm whose provider is at its reserve floor", () => {
    const floored = [makeArm("arm-claude-a", "claude-a"), makeArm("arm-claude-b", "claude-b")];
    const quotas = [{ providerId: "claude", weeklyRemainingPct: 3, weeklyResetAt: resetIn3Days }];
    expect(selectArmWithProviderPacing({ arms: floored, quotas, config: cfg, seed: 7, nowMs })).toBeNull();
    const withUntracked = [...floored, makeArm("arm-local", "baseline-local")];
    expect(selectArmWithProviderPacing({ arms: withUntracked, quotas, config: cfg, seed: 7, nowMs })?.arm.id).toBe("arm-local");
    // With pacing switched off the floor does not apply.
    expect(
      selectArmWithProviderPacing({ arms: floored, quotas, config: { ...cfg, enabled: false }, seed: 7, nowMs }),
    ).not.toBeNull();
  });

  // Provider names were matched as substrings, so 'baseline-topic' (and 'pipeline', 'api',
  // 'rapid') counted as the pi provider: with pi at its reserve floor the arm was never picked.
  it("matches a short provider name as a whole word in the arm slug", () => {
    const pick = (slug: string) =>
      selectArmWithProviderPacing({
        arms: [makeArm(`arm-${slug}`, slug, 20, 2)],
        quotas: [{ providerId: "pi", weeklyRemainingPct: 2, weeklyResetAt: resetIn3Days }],
        config: cfg,
        seed: 7,
        nowMs,
      });
    for (const slug of ["baseline-topic", "pipeline-v2", "rapid-api"]) {
      expect(pick(slug)?.providerId, slug).toBeNull();
      expect(pick(slug)?.pacingMultiplier, slug).toBe(1);
    }
    // A real pi arm is matched, so with pi at its floor it is not a candidate.
    expect(pick("pi-coder-v1")).toBeNull();
  });
});

// A weekly reset time that had passed clamped "time left" to 0, so expected remaining was 0%
// and every provider above its floor got the maximum boost until someone posted a new reset.
describe("a weekly reset that has passed", () => {
  const cfg = { enabled: true, reserveFloorPct: 5, minThrottleMultiplier: 0.2, maxBoostMultiplier: 1.8 };
  it("rolls forward by whole weeks instead of meaning no time left", () => {
    const now = Date.parse("2026-12-21T12:00:00Z");
    const stale = computeProviderPacingWeight(
      { providerId: "claude", weeklyRemainingPct: 50, weeklyResetAt: "2026-12-07T12:00:00Z", reserveFloorPct: 5 },
      cfg,
      now,
    );
    const rolled = computeProviderPacingWeight(
      { providerId: "claude", weeklyRemainingPct: 50, weeklyResetAt: "2026-12-28T12:00:00Z", reserveFloorPct: 5 },
      cfg,
      now,
    );
    expect(stale.expectedRemainingPct).toBe(rolled.expectedRemainingPct);
    expect(stale.pacingMultiplier).toBe(rolled.pacingMultiplier);
    expect(stale.expectedRemainingPct).toBe(100);
  });
});
