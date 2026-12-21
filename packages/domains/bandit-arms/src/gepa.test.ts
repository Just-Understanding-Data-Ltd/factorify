import { describe, expect, it } from "vitest";
import {
  buildGepaReflectionPrompt,
  computeParetoFrontier,
  harvestGoldenFewShots,
} from "./gepa";

describe("DSPy-inspired GEPA Pareto Evolution & MIPROv2 Few-Shot Bootstrapping", () => {
  it("retains non-dominated Pareto specialists (quality vs cost/speed) and drops dominated arms", () => {
    const frontier = computeParetoFrontier([
      {
        armId: "a1",
        slug: "claude-high-quality",
        parentArmId: null,
        optimizer: "human",
        status: "active",
        quality0to1: 0.94,
        humanAgreement0to1: 0.9,
        costUsdPerPass: 0.12,
        avgWallSec: 900,
        trials: 12,
      },
      {
        armId: "a2",
        slug: "gemini-fast-cheap",
        parentArmId: "a1",
        optimizer: "gepa",
        status: "active",
        quality0to1: 0.89,
        humanAgreement0to1: 0.85,
        costUsdPerPass: 0.06,
        avgWallSec: 620,
        trials: 10,
      },
      {
        armId: "a3",
        slug: "strictly-worse-arm",
        parentArmId: "a1",
        optimizer: "gepa",
        status: "candidate",
        quality0to1: 0.8,
        humanAgreement0to1: 0.7,
        costUsdPerPass: 0.15,
        avgWallSec: 1100,
        trials: 6,
      },
    ]);
    expect(frontier.map((a) => a.slug)).toEqual([
      "claude-high-quality",
      "gemini-fast-cheap",
    ]);
  });

  it("builds GEPA reflection prompts preserving immutable invariants and injects rich traces", () => {
    const prompt = buildGepaReflectionPrompt({
      factorySlug: "example-video-short",
      parentArmSlug: "claude-v1",
      signature: {
        stageId: "build",
        immutableInvariants: [
          "Mathematical answer must match verified ground truth",
          "Never set ANTHROPIC_API_KEY",
        ],
        mutableInstructions: "Use bold diagrams and sync cues cleanly.",
        fewShotDemos: [],
      },
      failingTraces: [
        {
          runId: "r-42",
          stageId: "build",
          rubricScore0to100: 78,
          failedCriteria: ["cues_sync"],
          gateError: "vertical-arrow drifted 0.50s",
          humanNote: "Arrow popped in slightly too late",
        },
      ],
    });
    expect(prompt).toContain("[IMMUTABLE] Mathematical answer must match verified ground truth");
    expect(prompt).toContain("vertical-arrow drifted 0.50s");
    expect(prompt).toContain("Arrow popped in slightly too late");
  });

  it("harvests human-approved golden few-shot demos first and excludes human-bad runs", () => {
    const demos = harvestGoldenFewShots(
      [
        { runId: "r1", rubricScore0to100: 95, passed: true, humanVerdict: "bad", summary: "Hallucinated pass" },
        { runId: "r2", rubricScore0to100: 91, passed: true, humanVerdict: "good", summary: "Net wont fold" },
        { runId: "r3", rubricScore0to100: 93, passed: true, humanVerdict: null, summary: "Coords rect" },
        { runId: "r4", rubricScore0to100: 84, passed: false, humanVerdict: "good", summary: "Below threshold" },
      ],
      2,
      88,
    );
    expect(demos.map((d) => d.runId)).toEqual(["r2", "r3"]);
  });
});
