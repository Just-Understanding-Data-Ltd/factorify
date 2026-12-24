import { describe, expect, it } from "vitest";
import {
  computeBetaCredibleInterval95,
  judgeArms,
  selectOuterLoopArm,
} from "./evaluation-design";
import type { TwoLevelArmState } from "./arm-schema";

describe("which arm the next run gets, and which arms to retire", () => {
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

  it("retires an arm that the leader surely beats, once it has had 20 runs", () => {
    const arms: ReadonlyArray<TwoLevelArmState> = [
      { id: "leader", slug: "gepa-v1", role: "gepa", version: 1, status: "active", alpha: 35, beta: 5, windowPosts: 38 },
      { id: "loser", slug: "bad-path", role: "explore", version: 1, status: "active", alpha: 4, beta: 36, windowPosts: 38 },
      { id: "young", slug: "mipro-v1", role: "mipro", version: 1, status: "active", alpha: 2, beta: 10, windowPosts: 10 },
    ];
    // "young" does no better, but has had 10 runs only.
    expect(judgeArms(arms)).toEqual({ leaderArmId: "leader", retireArmIds: ["loser"] });
    expect(judgeArms([...arms].reverse())).toEqual({ leaderArmId: "leader", retireArmIds: ["loser"] });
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

const arm = (id: string, alpha: number, beta: number, windowPosts = 10): TwoLevelArmState => ({
  id,
  slug: id,
  role: "explore",
  version: 1,
  status: "active",
  alpha,
  beta,
  windowPosts,
});

describe("a choice between arms whose draws are multiplied", () => {
  const good = arm("good", 90, 10);
  const fair = arm("fair", 60, 40);
  const poor = arm("poor", 10, 90);
  const arms = [good, fair, poor];
  const chosen = (multipliers: Readonly<Record<string, number>>, among: ReadonlyArray<TwoLevelArmState> = arms, seed = 42) =>
    selectOuterLoopArm({ arms: among, seed, multipliers: new Map(Object.entries(multipliers)) });

  it("goes by the draw times what it is multiplied by, and says what was drawn", () => {
    const plain = selectOuterLoopArm({ arms, seed: 42 });
    expect(plain).toMatchObject({ arm: { id: "good" }, reason: "thompson" });
    expect(chosen({})).toEqual(plain);
    expect(chosen({ good: 1.8, fair: 1.8, poor: 1.8 })).toEqual(plain);
    expect(chosen({ good: 0.25 })).toMatchObject({ arm: { id: "fair" }, reason: "thompson" });
    expect(chosen({ good: 0.25, fair: 0.25, poor: 1.8 })?.arm.id).toBe("good");
    expect(chosen({ fair: 1.8 })?.draw).toBeLessThan(1);
  });

  it("draws for every arm, so that one that is left out changes no draw of the others", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const without = selectOuterLoopArm({ arms: [arm("a", 20, 20), arm("b", 20, 20), arm("c", 1, 99)], seed });
      expect(chosen({ c: 0 }, [arm("a", 20, 20), arm("b", 20, 20), arm("c", 1, 99)], seed)).toEqual(without);
    }
  });

  it("leaves an arm out while another can be chosen, also one that is due for its share", () => {
    expect(chosen({ good: 0 })?.arm.id).toBe("fair");
    const starved = [good, fair, arm("poor", 10, 90, 1)];
    expect(chosen({}, starved)).toMatchObject({ arm: { id: "poor" }, reason: "floor" });
    expect(chosen({ poor: 0 }, starved)).toMatchObject({ arm: { id: "good" }, reason: "thompson" });
    // One that gets less than usual still gets its share, or nobody would learn how it does.
    expect(chosen({ poor: 0.25 }, starved)).toMatchObject({ arm: { id: "poor" }, reason: "floor" });
    const fresh = [arm("a", 1, 1, 0), arm("b", 1, 1, 0)];
    expect([chosen({}, fresh)?.arm.id, chosen({ a: 0 }, fresh)?.arm.id]).toEqual(["a", "b"]);
  });

  // @spec INV-DISPATCH-089
  it("chooses as if nothing was multiplied when every arm would be left out", () => {
    for (const among of [arms, [good, arm("late", 1, 1, 0)], [arm("a", 1, 1, 0), arm("b", 1, 1, 0)]]) {
      const none = Object.fromEntries(among.map(({ id }) => [id, 0]));
      expect(chosen(none, among)).toEqual(selectOuterLoopArm({ arms: among, seed: 42 }));
    }
  });
});
