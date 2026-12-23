import { describe, expect, it } from "vitest";
import {
  computeBetaCredibleInterval95,
  evaluateKillAndSpawn,
  selectOuterLoopArm,
} from "./evaluation-design";
import type { TwoLevelArmState } from "./arm-schema";

describe("Two-Level Evaluation Design (Outer Thompson + 10% Floor + Kill-and-Spawn)", () => {
  it("enforces the 10% allocation floor", () => {
    const arms: ReadonlyArray<TwoLevelArmState> = [
      { id: "a-base", slug: "baseline", role: "baseline", version: 1, status: "active", alpha: 18, beta: 4, windowPosts: 20 },
      { id: "a-exp", slug: "explore", role: "explore", version: 1, status: "active", alpha: 2, beta: 2, windowPosts: 1 },
    ];
    // explore has 1/21 = 4.7% < 10% floor -> must be selected via floor!
    const pick = selectOuterLoopArm({ arms, minShareFloor: 0.1, seed: 42 });
    expect(pick?.arm.id).toBe("a-exp");
    expect(pick?.reason).toBe("floor");
  });

  it("retires dominated arms after 20-post freeze window", () => {
    const arms: ReadonlyArray<TwoLevelArmState> = [
      { id: "leader", slug: "gepa-v1", role: "gepa", version: 1, status: "active", alpha: 35, beta: 5, windowPosts: 38 },
      { id: "loser", slug: "bad-path", role: "explore", version: 1, status: "active", alpha: 4, beta: 36, windowPosts: 38 },
      { id: "young", slug: "mipro-v1", role: "mipro", version: 1, status: "active", alpha: 2, beta: 10, windowPosts: 10 },
    ];
    const evalRes = evaluateKillAndSpawn({ arms, freezeWindowPosts: 20 });
    expect(evalRes.leaderArmId).toBe("leader");
    // loser (38 posts >= 20, ciHigh well below leader ciLow) is retired; young (10 posts < 20) stays protected!
    expect(evalRes.retireArmIds).toEqual(["loser"]);
    expect(computeBetaCredibleInterval95(35, 5).ciLow).toBeGreaterThan(computeBetaCredibleInterval95(4, 36).ciHigh);
  });
  it("caps minShareFloor in selectOuterLoopArm for >10 arms", () => {
    const twelveArms: ReadonlyArray<TwoLevelArmState> = Array.from({ length: 12 }, (_, i) => ({
      id: `arm_${i}`,
      slug: `path-${i}`,
      role: "baseline",
      version: 1,
      status: "active",
      alpha: i === 0 ? 50 : 2,
      beta: i === 0 ? 2 : 50,
      windowPosts: 10,
    }));
    const pick = selectOuterLoopArm({ arms: twelveArms, minShareFloor: 0.1, seed: 42 });
    expect(pick?.reason).toBe("thompson");
  });
});
