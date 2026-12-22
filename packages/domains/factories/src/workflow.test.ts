import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { DurableDeferred, WorkflowEngine } from "effect/workflow";
import {
  evaluateApprovalGate,
  FactoryGateWorkflow,
  FactoryGateWorkflowLive,
  HUMAN_APPROVAL_SIGNAL,
  HumanApprovalDeferred,
  WorkflowSignalDeferred,
  humanApprovalSignalName,
  isHumanApprovalSignal,
  makeWorkflowSignalDeferred,
  parseHumanApprovalSignalPayload,
} from "./workflow";
import { buildConfigAwareActivityKey, hashRunConfig } from "./dag";

describe("Effect Workflows & Approval Primitives (needs_human_approve / auto_approve)", () => {
  it("evaluates auto_approve vs needs_human_approve deterministically", () => {
    const autoPass = evaluateApprovalGate(
      {
        mode: "auto_approve",
        autoApproveIf: { minRubricScore: 85, maxBlockers: 0, requireDeterministicPass: true },
        fallbackOnConditionFail: "needs_human_approve",
      },
      { rubricScore0to100: 91, blockerCount: 0, deterministicPassed: true },
    );
    expect(autoPass.action).toBe("auto_approved");

    const fallbackHuman = evaluateApprovalGate(
      {
        mode: "auto_approve",
        autoApproveIf: { minRubricScore: 85, maxBlockers: 0, requireDeterministicPass: true },
        fallbackOnConditionFail: "needs_human_approve",
      },
      { rubricScore0to100: 78, blockerCount: 1, deterministicPassed: true },
    );
    expect(fallbackHuman.action).toBe("needs_human_approve");
  });

  it("auto_approve passes unscored work unless the gate names a score to reach", () => {
    const unscored = { rubricScore0to100: undefined, blockerCount: 0, deterministicPassed: true };
    expect(evaluateApprovalGate({ mode: "auto_approve", autoApproveIf: { maxBlockers: 0 } }, unscored).action).toBe("auto_approved");
    expect(evaluateApprovalGate({ mode: "auto_approve", autoApproveIf: { minRubricScore: 80 } }, unscored).action).toBe("needs_human_approve");
  });

  it("auto_approve resolves inside Effect Workflow without suspending", async () => {
    const layer = FactoryGateWorkflowLive.pipe(Layer.provideMerge(WorkflowEngine.layerMemory));
    const res = await Effect.runPromise(
      FactoryGateWorkflow.execute({
        runId: "run-auto-1",
        gateId: "component-promote",
        mode: "auto_approve",
        minRubricScore: 85,
        maxBlockers: 0,
        requireDeterministicPass: true,
        rubricScore0to100: 92,
        blockerCount: 0,
        deterministicPassed: true,
      }).pipe(Effect.provide(layer)),
    );
    expect(res.decision).toBe("approved");
    expect(res.modeApplied).toBe("auto_approve");
  });

  it("needs_human_approve suspends on DurableDeferred and resumes cleanly on mobile tap", async () => {
    const layer = FactoryGateWorkflowLive.pipe(Layer.provideMerge(WorkflowEngine.layerMemory));
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const payload = {
          runId: "run-hitl-1",
          gateId: "final-review",
          mode: "needs_human_approve" as const,
          minRubricScore: 85,
          maxBlockers: 0,
          requireDeterministicPass: true,
          rubricScore0to100: 88,
          blockerCount: 0,
          deterministicPassed: true,
        };
        const execId = yield* FactoryGateWorkflow.execute(payload, { discard: true });
        const token = DurableDeferred.tokenFromExecutionId(HumanApprovalDeferred, {
          workflow: FactoryGateWorkflow,
          executionId: execId,
        });
        yield* DurableDeferred.succeed(HumanApprovalDeferred, {
          token,
          value: {
            decision: "approved",
            reviewer: "reviewer@example.com",
            note: "Lip sync and board timing look sharp",
          },
        });
        return yield* FactoryGateWorkflow.execute(payload);
      }).pipe(Effect.provide(layer)),
    );
    expect(result.decision).toBe("approved");
    expect(result.modeApplied).toBe("needs_human_approve");
    expect(result.reviewer).toBe("reviewer@example.com");
  });

  it("imprints canonical key-order-independent runConfigSha256 into run hashes and activity keys", () => {
    const h1 = hashRunConfig({
      model: "claude-cli:sonnet",
      temperature: 0.7,
      rubric: { id: "v2", passThreshold: 85 },
    });
    const h2 = hashRunConfig({
      rubric: { passThreshold: 85, id: "v2" },
      temperature: 0.7,
      model: "claude-cli:sonnet",
    });
    const hChanged = hashRunConfig({
      model: "claude-cli:sonnet",
      temperature: 0.5,
      rubric: { id: "v2", passThreshold: 85 },
    });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hChanged);
    expect(buildConfigAwareActivityKey("run-1", "script", h1)).toBe(`run-1:script:${h1.slice(0, 12)}`);
  });

  it("models generic WorkflowSignal DurableDeferreds with human_approval as a typed specialization", () => {
    expect(WorkflowSignalDeferred.name).toBe("FactorifyWorkflowSignal");
    const overrideSig = makeWorkflowSignalDeferred("override_params", Schema.Struct({ temperature: Schema.Number }));
    expect(overrideSig.name).toBe("FactorifySignal:override_params");

    expect(humanApprovalSignalName()).toBe(HUMAN_APPROVAL_SIGNAL);
    expect(humanApprovalSignalName("final_gate")).toBe("human_approval:final_gate");
    expect(isHumanApprovalSignal("human_approval")).toBe(true);
    expect(isHumanApprovalSignal("human_approval:final_gate")).toBe(true);
    expect(isHumanApprovalSignal("override_params")).toBe(false);

    const parsed = parseHumanApprovalSignalPayload(
      JSON.stringify({ decision: "approve", note: "Ship it" }),
      "operator",
    );
    expect(parsed).toEqual({
      decision: "approved",
      reviewer: "operator",
      note: "Ship it",
    });

    const rewind = parseHumanApprovalSignalPayload(
      JSON.stringify({ decision: "rewind", rewindToStage: "script" }),
      "reviewer-1",
    );
    expect(rewind).toEqual({
      decision: "rewind",
      reviewer: "reviewer-1",
      rewindToStage: "script",
    });
  });
});
