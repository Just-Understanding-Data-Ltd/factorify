import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHostPool } from "@tx-agent-kit/hosts";
import { buildRunManifest, validateAndPlanDag } from "@tx-agent-kit/factories";
import { computeJudgeAlignment, evaluateRubric } from "@tx-agent-kit/rubrics";
import { computeCompositeReward, selectBanditArm } from "@tx-agent-kit/bandit-arms";
import { backupAndPruneRun, makeLocalFsStorageAdapter, makeR2StorageAdapter } from "./storage";

describe("Factorify Core Engine (HostPool, DAG, Rubrics, Bandits, R2 Storage)", () => {
  it("HostPool fails over automatically from offline host to the GPU worker", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const pool = yield* makeHostPool([
          {
            slug: "laptop",
            name: "Laptop",
            sshTarget: "ops@laptop",
            capabilities: ["gpu:heavy", "render"],
            adaptive: { minConcurrency: 1, maxConcurrency: 1, initialConcurrency: 1 },
          },
          {
            slug: "studio",
            name: "GPU Worker",
            sshTarget: "ops@gpu-worker",
            capabilities: ["gpu:heavy", "render"],
            adaptive: { minConcurrency: 1, maxConcurrency: 1, initialConcurrency: 1 },
          },
        ]);
        return yield* pool.dispatch("gpu:heavy", (h) =>
          h.slug === "laptop"
            ? Effect.fail("ECONNREFUSED laptop offline")
            : Effect.succeed(`rendered-on-${h.slug}`),
        );
      }),
    );
    expect(out.hostSlug).toBe("studio");
    expect(out.value).toBe("rendered-on-studio");

    // Dynamic worker register, drain, and deregister
    const dyn = await Effect.runPromise(
      Effect.gen(function* () {
        const pool = yield* makeHostPool([]);
        yield* pool.registerHost({
          slug: "studio",
          name: "GPU Worker",
          sshTarget: "ops@gpu-worker",
          capabilities: ["gpu:heavy", "render"],
          adaptive: { minConcurrency: 1, maxConcurrency: 2, initialConcurrency: 1 },
        });
        const r1 = yield* pool.dispatch("render", (h) => Effect.succeed(h.slug));
        const drained = yield* pool.drainHost("studio");
        const afterDrain = yield* Effect.exit(
          pool.dispatch("render", (h) => Effect.succeed(h.slug)),
        );
        const removed = yield* pool.deregisterHost("studio");
        const remaining = yield* pool.snapshots;
        return { r1, drained, afterDrain, removed, remaining };
      }),
    );
    expect(dyn.r1.hostSlug).toBe("studio");
    expect(dyn.drained).toBe(true);
    expect(dyn.afterDrain._tag).toBe("Failure");
    expect(dyn.removed).toBe(true);
    expect(dyn.remaining).toHaveLength(0);
  });

  it("StageDAG plans waves topologically, rejects cycles, and builds deterministic RunManifest", () => {
    const ok = validateAndPlanDag([
      { id: "research", kind: "research", dependsOn: [], resourceQueue: "agent:code", timeoutSec: 120, maxAttempts: 2 },
      { id: "generate", kind: "generate", dependsOn: ["research"], resourceQueue: "agent:code", timeoutSec: 180, maxAttempts: 2 },
      { id: "lipsync", kind: "local-model", dependsOn: ["generate"], resourceQueue: "gpu:heavy", timeoutSec: 600, maxAttempts: 2 },
      { id: "build", kind: "code-agent", dependsOn: ["generate"], resourceQueue: "agent:code", timeoutSec: 600, maxAttempts: 2 },
      { id: "render", kind: "render", dependsOn: ["lipsync", "build"], resourceQueue: "render", timeoutSec: 180, maxAttempts: 2 },
      { id: "eval", kind: "eval", dependsOn: ["render"], resourceQueue: "agent:critic", timeoutSec: 300, maxAttempts: 1, rewindTo: "build", maxRewinds: 2 },
    ]);
    expect(ok.ok).toBe(true);
    expect(ok.waves.map((w) => w.map((s) => s.id))).toEqual([
      ["research"],
      ["generate"],
      ["lipsync", "build"],
      ["render"],
      ["eval"],
    ]);

    const cyclic = validateAndPlanDag([
      { id: "a", kind: "generate", dependsOn: ["b"], resourceQueue: "agent:code", timeoutSec: 60, maxAttempts: 1 },
      { id: "b", kind: "eval", dependsOn: ["a"], resourceQueue: "agent:critic", timeoutSec: 60, maxAttempts: 1 },
    ]);
    expect(cyclic.ok).toBe(false);

    const m1 = buildRunManifest({
      runId: "r1",
      factorySlug: "example-video-short",
      factoryVersion: "1.0.0",
      createdAt: "2026-12-20T20:00:00Z",
      inputPayload: { b: 2, a: "nvr" },
      armId: "arm-claude",
      armVector: {
        promptHashes: { script: "abc" },
        codeModel: "claude-cli:sonnet",
        criticModel: "gemini-4-neon-high",
        lipsyncModel: "local-ltx23-mlx-a2v",
        ttsVoice: "elevenlabs:Nadia",
        avatarId: "outfit-cream-mic-left",
        hookCategory: "subject",
        templateFamily: "quick-v2",
        seed: 1,
      },
      banditDecision: { policy: "thompson", explored: false, candidateArms: ["arm-claude", "arm-gemini"] },
    });
    const m2 = buildRunManifest({ ...m1, inputPayload: { a: "nvr", b: 2 } });
    expect(m1.inputSha256).toBe(m2.inputSha256);
  });

  it("Rubric evaluator weights criteria, enforces hard blockers, and computes Cohen's kappa alignment", () => {
    const criteria = [
      { id: "accuracy", label: "Math accuracy", description: "Correct answer", evaluator: "llm-judge" as const, scale: "binary" as const, weight: 2, hardBlocker: true },
      { id: "visuals", label: "Visual clarity", description: "Clean board", evaluator: "vision-judge" as const, scale: "0-10" as const, weight: 3 },
    ];
    const pass = evaluateRubric(criteria, [
      { criterionId: "accuracy", rawScore: 1, passed: true, evidence: "Verified" },
      { criterionId: "visuals", rawScore: 9, passed: true, evidence: "Crisp" },
    ], 85);
    expect(pass.passed).toBe(true);
    expect(pass.overallScore0to100).toBe(94);

    const blocked = evaluateRubric(criteria, [
      { criterionId: "accuracy", rawScore: 0, passed: false, evidence: "Wrong sum" },
      { criterionId: "visuals", rawScore: 10, passed: true, evidence: "Pretty" },
    ], 60);
    expect(blocked.passed).toBe(false);
    expect(blocked.blockerIds).toEqual(["accuracy"]);

    const align = computeJudgeAlignment([
      { runId: "1", aiPass: true, humanPass: true },
      { runId: "2", aiPass: true, humanPass: true },
      { runId: "3", aiPass: false, humanPass: false },
      { runId: "4", aiPass: true, humanPass: false },
    ]);
    expect(align.agreementRate).toBe(0.75);
    expect(align.falsePositiveRate).toBe(0.5);
    expect(align.cohensKappa).toBeGreaterThan(0.4);
  });

  it("Bandit allocator enforces sample floor, computes composite rewards, and exploits winning arms", () => {
    const rGood = computeCompositeReward({ rubricScore0to100: 92, passed: true, humanVerdict: "good", cashUsd: 0.08 });
    const rBad = computeCompositeReward({ rubricScore0to100: 88, passed: true, humanVerdict: "bad", cashUsd: 0.08 });
    expect(rGood).toBeGreaterThan(0.9);
    expect(rBad).toBeLessThan(0.2);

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

  it("StorageAdapter backs up verified artifacts to R2/local and prunes intermediates ONLY after backup succeeds", async () => {
    const root = await mkdtemp(join(tmpdir(), "factorify-store-"));
    try {
      const finalFile = join(root, "out", "short.mp4");
      const tempDir = join(root, "renders", "round-1");
      await mkdir(join(root, "out"), { recursive: true });
      await mkdir(tempDir, { recursive: true });
      await writeFile(finalFile, "fake-mp4-bytes");
      await writeFile(join(tempDir, "draft.mp4"), "intermediate-render-bytes");

      const uploadedKeys: Array<string> = [];
      const r2 = makeR2StorageAdapter({
        bucket: "factorify-artifacts",
        accountId: "test-acct",
        publicBaseUrl: "https://r2.factorify.local",
        execWrangler: async (args) => {
          uploadedKeys.push(args.join(" "));
          return { ok: true, stderr: "" };
        },
      });
      const report = await Effect.runPromise(
        backupAndPruneRun({
          adapter: r2,
          finalArtifactPath: finalFile,
          storageKey: "runs/r1/short.mp4",
          contentType: "video/mp4",
          intermediateDirs: [tempDir],
        }),
      );
      expect(report.backup.backend).toBe("cloudflare-r2");
      expect(report.backup.uri).toBe("https://r2.factorify.local/runs/r1/short.mp4");
      expect(report.removedDirs).toEqual([tempDir]);
      expect(report.freedBytes).toBeGreaterThan(0);
      expect(uploadedKeys[0]).toContain("factorify-artifacts/runs/r1/short.mp4");

      const local = makeLocalFsStorageAdapter(join(root, "archive"));
      const localRes = await Effect.runPromise(
        local.putFile({ localPath: finalFile, key: "runs/r1/short.mp4", contentType: "video/mp4" }),
      );
      expect(localRes.bytes).toBe(14);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
