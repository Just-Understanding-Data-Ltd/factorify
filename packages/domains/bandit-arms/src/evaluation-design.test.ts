import { describe, expect, it } from "vitest";
import {
  applyWeeklyDriftDecay,
  computeBetaCredibleInterval95,
  computeFunnelAttribution,
  formatStageAttributionForGepa,
  FUNNEL_TEMPLATES,
  evaluateFixedHit,
  evaluateKillAndSpawn,
  lockRewardDefinition,
  selectOuterLoopArm,
  type TwoLevelArmState,
} from "./evaluation-design";

describe("Two-Level Evaluation Design (Outer Thompson + 10% Floor + 0.95 Decay + Kill-and-Spawn)", () => {
  it("enforces fixed upfront reward definition and 10% allocation floor", () => {
    const reward = lockRewardDefinition({ id: "rew-v1", metricKey: "rubric_score", hitThreshold: 85 });
    expect(reward.definitionSha256).toHaveLength(64);
    expect(evaluateFixedHit(reward, 85)).toBe(true);
    expect(evaluateFixedHit(reward, 84.9)).toBe(false);

    const arms: ReadonlyArray<TwoLevelArmState> = [
      { id: "a-base", slug: "baseline", role: "baseline", version: 1, status: "active", alpha: 18, beta: 4, windowPosts: 20 },
      { id: "a-exp", slug: "explore", role: "explore", version: 1, status: "active", alpha: 2, beta: 2, windowPosts: 1 },
    ];
    // explore has 1/21 = 4.7% < 10% floor -> must be selected via floor!
    const pick = selectOuterLoopArm({ arms, minShareFloor: 0.1, seed: 42 });
    expect(pick?.arm.id).toBe("a-exp");
    expect(pick?.reason).toBe("floor");
  });

  it("applies 0.95 weekly drift decay and retires dominated arms after 20-post freeze window", () => {
    const arm: TwoLevelArmState = {
      id: "a1",
      slug: "gepa-v1",
      role: "gepa",
      version: 1,
      status: "active",
      alpha: 21,
      beta: 11,
      windowPosts: 30,
    };
    const decayed = applyWeeklyDriftDecay(arm, 0.95);
    expect(decayed.alpha).toBe(20); // 1 + 20 * 0.95
    expect(decayed.beta).toBe(10.5); // 1 + 10 * 0.95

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
  it("computes user-defined conditional funnel attribution from custom metrics + shipped templates", () => {
    // 1. Using shipped short-form video template
    const vid = computeFunnelAttribution(FUNNEL_TEMPLATES.shortFormVideo, {
      impressions: 1000,
      held_3s: 200,
      watched_full: 150,
      profile_clicks: 60,
    });
    expect(vid.steps[0]?.conditionalRate).toBe(0.2);
    expect(vid.steps[1]?.conditionalRate).toBe(0.75);
    expect(vid.steps[2]?.conditionalRate).toBe(0.4);
    expect(vid.bottleneckStageId).toBe("hook");
    expect(formatStageAttributionForGepa(vid)).toContain("Bottleneck stage: hook");

    // 2. Using a completely custom user-defined funnel from arbitrary custom metrics
    const custom = computeFunnelAttribution(
      {
        id: "custom-quiz-funnel",
        name: "Custom Quiz Funnel",
        entryMetricKey: "quiz_started",
        steps: [
          { stageId: "q1_prompt", metricKey: "answered_q1", label: "Q1 Completion" },
          { stageId: "hint_engine", metricKey: "completed_all", label: "Full Finish | Q1" },
        ],
      },
      { quiz_started: 500, answered_q1: 450, completed_all: 180 },
    );
    expect(custom.steps[0]?.conditionalRate).toBe(0.9);
    expect(custom.steps[1]?.conditionalRate).toBe(0.4);
    expect(custom.bottleneckStageId).toBe("hint_engine");
  });

  it("caps minShareFloor in selectOuterLoopArm for >10 arms and returns null bottleneck on zero funnel traffic", () => {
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

    const zeroFunnel = computeFunnelAttribution(
      {
        id: "f1",
        name: "Empty",
        entryMetricKey: "impressions",
        steps: [
          { stageId: "hook", metricKey: "views", label: "Hold" },
          { stageId: "cta", metricKey: "clicks", label: "Click" },
        ],
      },
      { impressions: 0, views: 0, clicks: 0 },
    );
    expect(zeroFunnel.bottleneckStageId).toBeNull();
  });
});
