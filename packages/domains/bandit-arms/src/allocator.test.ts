import { describe, expect, it } from "vitest";
import { selectBanditArm } from "./allocator";

describe("bandit arm selection", () => {
  it("gives an under-sampled arm its turn first, then favours the winner", () => {
    const arms = [
      { id: "a1", slug: "claude-sonnet", status: "active" as const, trials: 20, successes: 18, rewardSum: 18.2, totalCostUsd: 1.2 },
      { id: "a2", slug: "gemini-neon", status: "active" as const, trials: 20, successes: 9, rewardSum: 9.5, totalCostUsd: 1.2 },
      { id: "a3", slug: "new-arm", status: "active" as const, trials: 1, successes: 1, rewardSum: 0.9, totalCostUsd: 0.06 },
    ];
    // Sample floor picks under-sampled arm first
    const floorPick = selectBanditArm({ arms, policy: "thompson", sampleFloor: 3, seed: 42 });
    expect(floorPick?.armSlug).toBe("new-arm");
    expect(floorPick?.explored).toBe(true);

    // Once sampled, UCB1/Thompson strongly favours winning arm
    const mature = arms.slice(0, 2);
    const ucbPick = selectBanditArm({ arms: mature, policy: "ucb1", minExplorationPct: 0, sampleFloor: 3, seed: 42 });
    expect(ucbPick?.armSlug).toBe("claude-sonnet");
  });
});
