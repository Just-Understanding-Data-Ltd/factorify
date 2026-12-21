import { describe, expect, it } from "vitest";
import { computeBenchmarkComparison } from "./benchmark";
import {
  readJsonPath,
  resolveNextStageTransition,
  type JsonVal,
  type StageTransitionEdge,
} from "./transitions";
import {
  mapWebhookToFactoryPayload,
  matchesWebhookFilters,
  signWebhookPayload,
  verifyWebhookHmacSha256,
} from "./webhook-trigger";

describe("Typed Workflow Transitions, Signed Webhook Triggers & Offline Benchmark Comparison", () => {
  it("evaluates conditional branch, skip, and bounded loop stage transitions", () => {
    const edges: ReadonlyArray<StageTransitionEdge> = [
      {
        from: "eval",
        to: "script",
        kind: "loop",
        conditionLabel: "Rewind to script when score < 70",
        when: { kind: "rubric_lt", threshold: 70 },
        maxLoops: 1,
      },
      {
        from: "eval",
        to: "publish",
        kind: "branch",
        conditionLabel: "Publish when score >= 70",
        when: { kind: "rubric_gte", threshold: 70 },
      },
      {
        from: "eval",
        to: "__end__",
        kind: "skip",
        conditionLabel: "Stop after loop cap exceeded",
        when: { kind: "always" },
      },
    ];

    const low1 = resolveNextStageTransition("eval", edges, { status: "completed", rubricScore: 62 });
    expect(low1.nextStage).toBe("script");
    expect(low1.matchedEdge?.kind).toBe("loop");

    // Loop cap reached -> skips loop and falls through to terminal edge
    const low2 = resolveNextStageTransition("eval", edges, {
      status: "completed",
      rubricScore: 62,
      loopCounts: { "eval->script": 1 },
    });
    expect(low2.nextStage).toBeNull();
    expect(low2.matchedEdge?.kind).toBe("skip");

    const high = resolveNextStageTransition("eval", edges, { status: "completed", rubricScore: 88 });
    expect(high.nextStage).toBe("publish");
  });

  it("verifies HMAC-SHA256 webhook signatures, evaluates filters, and maps typed payloads", () => {
    const parsed: Record<string, JsonVal> = {
      event: "issue.created",
      severity: "fatal",
      data: { title: "Fix crash" },
    };
    const raw = JSON.stringify(parsed);
    const sig = signWebhookPayload(raw, "whsec_test_123");
    expect(verifyWebhookHmacSha256(raw, "whsec_test_123", sig)).toBe(true);
    expect(verifyWebhookHmacSha256(raw, "wrong_secret", sig)).toBe(false);
    expect(verifyWebhookHmacSha256(raw, "whsec_test_123", "sha256=deadbeef")).toBe(false);

    expect(
      matchesWebhookFilters(parsed, [
        { path: "event", op: "eq", value: "issue.created" },
        { path: "severity", op: "in", value: ["error", "fatal"] },
      ]).matched,
    ).toBe(true);
    expect(
      matchesWebhookFilters(parsed, [{ path: "severity", op: "eq", value: "info" }]).matched,
    ).toBe(false);

    const mapped = mapWebhookToFactoryPayload(parsed, [
      { targetField: "topic", sourcePath: "data.title" },
      { targetField: "source", sourcePath: "missing.path", fallback: "webhook" },
    ]);
    expect(mapped).toEqual({ topic: "Fix crash", source: "webhook" });
  });

  it("resolves payload paths through own JSON properties only", () => {
    const payload: Record<string, JsonVal> = { labels: ["bug", "p1"], data: {} };
    expect(readJsonPath(payload, "labels.1")).toBe("p1");
    expect(readJsonPath(payload, "labels.length")).toBe(2);
    expect(readJsonPath(payload, "labels.01")).toBeUndefined();
    // Inherited members such as constructor must not count as payload fields.
    expect(readJsonPath(payload, "constructor")).toBeUndefined();
    expect(readJsonPath(payload, "data.toString")).toBeUndefined();
    expect(matchesWebhookFilters(payload, [{ path: "constructor", op: "exists" }]).matched).toBe(false);
    expect(
      mapWebhookToFactoryPayload(payload, [
        { targetField: "proto", sourcePath: "__proto__", fallback: "none" },
      ]),
    ).toEqual({ proto: "none" });
  });

  it("computes side-by-side benchmark matrix with baseline delta and cost-aware winner", () => {
    const matrix = computeBenchmarkComparison(
      [
        { caseId: "c1", caseTitle: "Case 1", armId: "arm-base", armSlug: "baseline", rubricScore: 80, passed: true, costMillicents: 5000, durationMs: 3000 },
        { caseId: "c2", caseTitle: "Case 2", armId: "arm-base", armSlug: "baseline", rubricScore: 84, passed: true, costMillicents: 5000, durationMs: 3200 },
        { caseId: "c1", caseTitle: "Case 1", armId: "arm-gepa", armSlug: "gepa-v2", rubricScore: 90, passed: true, costMillicents: 4200, durationMs: 2800 },
        { caseId: "c2", caseTitle: "Case 2", armId: "arm-gepa", armSlug: "gepa-v2", rubricScore: 92, passed: true, costMillicents: 4200, durationMs: 2900 },
      ],
      "arm-base",
    );
    expect(matrix.winnerArmId).toBe("arm-gepa");
    expect(matrix.armSummaries[0]?.avgScore).toBe(91);
    expect(matrix.armSummaries[0]?.deltaVsBaseline).toBe(9);
    expect(matrix.armSummaries[1]?.isBaseline).toBe(true);
  });
});
