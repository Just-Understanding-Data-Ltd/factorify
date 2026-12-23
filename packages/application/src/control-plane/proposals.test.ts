/** First-class GEPA proposals resource: preview, idempotent create, list, get (including pruned), cancel, decide. */
import { mergeFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { pruneClosedRunHistory } from "@factorify/factory-runs";
import { ACCEPTED_STEP, PROPOSAL_FACTORY_ID } from "@factorify/optimizer";
import { Effect, Result } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "@factorify/testing/testing";
import { sweepProposals } from "./gepa";
import { registerVerticalPlugin } from "./plugins";
import { factory, ok, openWorkflowTest, type WorkflowTest } from "./run-workflow/testing";
import type { VerticalFactorySpec } from "./schemas";
import {
  cancelProposal,
  createProposal,
  decideProposal,
  getProposal,
  listProposals,
  previewProposal,
} from "./use-cases/proposals";
import { recordRunMetric } from "./use-cases/run-telemetry";

const open: Array<WorkflowTest> = [];
afterEach(() => {
  for (const test of open.splice(0)) test.close();
});

const agents = [{ name: "writer", instructions: "Write in Markdown." }, { name: "critic" }];

const setup = async (gepa: Partial<FactorifyConfig["gepa"]> = { enabled: true, maxPerDay: 20 }, over: Partial<VerticalFactorySpec> = {}) => {
  const test = await run(openWorkflowTest(mergeFactorifyConfig({ gepa, alerts: { andonConsecutiveFailures: 100 } })));
  open.push(test);
  await run(
    registerVerticalPlugin(test.db, {
      id: "news",
      name: "News",
      version: "1",
      rubrics: [
        {
          id: "news-rubric",
          name: "R",
          version: "1",
          passThreshold: 80,
          criteriaJson: JSON.stringify([{ id: "clear", label: "Clear to read", weight: 1, hardBlocker: false }]),
        },
      ],
      factories: [
        factory("news", {
          defaultRubricId: "news-rubric",
          approvalMode: "auto_approve",
          agents,
          improve: { agents: ["writer"], keep: ["Name every source"] },
          ...over,
        }),
      ],
      arms: [{ id: "base", factoryId: "news", slug: "base", status: "active", configJson: '{"tone":"dry"}' }],
    }),
  );

  const article = async (runId: string, score: number, text = `Text of ${runId}`) => {
    await run(test.push(runId, "news"));
    const attempt = await run(test.take(runId));
    await run(attempt.startStep("draft"));
    await run(
      attempt.finishStep("draft", ok({ value: text, thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), {
        agents: [{ agent: "writer", instanceId: "claude" }],
      }),
    );
    const passed = score >= 80;
    await run(attempt.startStep("check", "eval"));
    await run(
      attempt.finishStep(
        "check",
        ok({ score, blockers: 0, note: "A note", passed, criteria: [{ id: "clear", score, passed, evidence: `Evidence of ${runId}` }] }),
        { kind: "eval", score, blockers: 0 },
      ),
    );
    await run(attempt.finish());
  };

  const finishProposal = async (runId: string, instructions = "Write in Markdown. Lead with the point.") => {
    await run(test.register("gepa", { workflows: ["factorify-gepa@1"] }));
    const attempt = await run(test.take(runId, "gepa"));
    const proposal = { diagnosis: "The point comes late", instructions };
    await run(attempt.step(ACCEPTED_STEP, proposal));
    expect(await run(attempt.finish(ok(proposal)))).toBe("passed");
  };

  const rowCounts = () =>
    test.db.raw
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM factories) AS factories,
          (SELECT COUNT(*) FROM queues) AS queues,
          (SELECT COUNT(*) FROM factory_runs) AS runs,
          (SELECT COUNT(*) FROM bandit_arms) AS arms,
          (SELECT COUNT(*) FROM factory_events) AS events,
          (SELECT COUNT(*) FROM audit_log) AS audits`,
      )
      .get();

  return { ...test, article, finishProposal, rowCounts };
};

describe("proposals resource", () => {
  // @spec INV-GEPA-016
  it("preview returns exact evidence or refusal reason and has zero side effects", async () => {
    const test = await setup(
      { enabled: true, maxPerDay: 10 },
      {
        reward: { scoreWeight: 0, metrics: [{ metric: "stayed_pct", weight: 1, fullMarkAt: 100 }] },
        improve: { agents: ["writer"], keep: ["Name every source"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
      },
    );
    for (const id of ["r1", "r2", "r3", "r4"]) await test.article(id, 90);
    await run(recordRunMetric.run(test.deps, { runId: "r1", metricKey: "stayed_pct", value: 20, unit: "percent", source: "api" }));
    await run(recordRunMetric.run(test.deps, { runId: "r2", metricKey: "stayed_pct", value: 50, unit: "percent", source: "api" }));
    await run(recordRunMetric.run(test.deps, { runId: "r3", metricKey: "stayed_pct", value: 60, unit: "percent", source: "api" }));

    const beforeRefused = test.rowCounts();
    const refusedPreview = await run(previewProposal.run(test.deps, { factoryId: "news" }));
    expect(refusedPreview).toMatchObject({
      ok: true,
      canPropose: false,
      cohortSize: 3,
      refusal: { code: "conflict", later: true },
    });
    if (!refusedPreview.canPropose) expect(refusedPreview.refusal.message).toMatch(/3 of 4 runs measured/);
    expect(test.rowCounts()).toEqual(beforeRefused);

    await run(recordRunMetric.run(test.deps, { runId: "r4", metricKey: "stayed_pct", value: 90, unit: "percent", source: "api" }));
    const beforeReady = test.rowCounts();
    const readyPreview = await run(previewProposal.run(test.deps, { factoryId: "news" }));
    expect(readyPreview.canPropose).toBe(true);
    if (readyPreview.canPropose) {
      expect(readyPreview.cohortSize).toBe(4);
      expect(readyPreview.mode).toBe("reward");
      expect(readyPreview.traces.map(({ runId }) => runId)).toEqual(["r1"]);
      expect(readyPreview.goodExamples.map(({ runId }) => runId)).toEqual(["r4"]);
      expect(readyPreview.traces[0]?.problem).toContain("stayed_pct 20 (median 55)");
      expect(readyPreview.goodExamples[0]?.feedback).toContain("stayed_pct 90 (median 55)");
    }
    // Zero rows written anywhere.
    expect(test.rowCounts()).toEqual(beforeReady);

    // Create agrees with preview on agent, parentArmId, and evidence.
    const created = await run(createProposal.run(test.deps, { factoryId: "news" }));
    const detail = await run(getProposal.run(test.deps, { proposalId: created.proposalId }));
    if (readyPreview.canPropose) {
      expect(detail.agent).toBe(readyPreview.agent);
      expect(detail.parentArmId).toBe(readyPreview.parentArmId);
      expect(detail.evidence?.traces).toEqual(readyPreview.traces);
      expect(detail.evidence?.goodExamples).toEqual(readyPreview.goodExamples);
    }
  });

  // @spec INV-GEPA-017
  it("create with idempotencyKey replays matching input, conflicts on different input, and dedupes concurrent calls", async () => {
    const test = await setup({ enabled: true, maxPerDay: 1 });
    await test.article("bad", 40);

    // Concurrent calls with the same idempotencyKey create strictly one run.
    const concurrent = await Promise.all(
      [1, 2, 3].map(() => run(createProposal.run(test.deps, { factoryId: "news", idempotencyKey: "req-1" }))),
    );
    const ids = new Set(concurrent.map(({ proposalId }) => proposalId));
    expect(ids.size).toBe(1);
    expect(concurrent.filter(({ created }) => created)).toHaveLength(1);
    expect(concurrent.filter(({ created }) => !created)).toHaveLength(2);
    const [firstId] = ids;

    // Even with maxPerDay = 1 exhausted and proposal under way, replaying the same key and input returns the first proposal.
    const replay = await run(createProposal.run(test.deps, { factoryId: "news", idempotencyKey: "req-1" }));
    expect(replay.proposalId).toBe(firstId);
    expect(replay.created).toBe(false);

    // Same key with different input (different agent, parentArmId, or factoryId) is a 409 conflict.
    for (const different of [
      { factoryId: "news", agent: "writer", idempotencyKey: "req-1" },
      { factoryId: "news", parentArmId: "base", idempotencyKey: "req-1" },
      { factoryId: "other-factory", idempotencyKey: "req-1" },
    ]) {
      const res = await run(Effect.result(createProposal.run(test.deps, different)));
      expect(Result.isFailure(res)).toBe(true);
      if (Result.isFailure(res)) {
        expect(res.failure.code).toBe("conflict");
        expect(res.failure.message).toMatch(/idempotency key/i);
      }
    }

    const count = Number(
      test.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs WHERE factory_id = ?`).get(PROPOSAL_FACTORY_ID)?.["n"],
    );
    expect(count).toBe(1);
  });

  // @spec INV-GEPA-015, INV-GEPA-018
  it("tracks lifecycle through list, get (including after journal pruning), cancel, and idempotent decide", async () => {
    const test = await setup({ enabled: true, maxPerDay: 10 });
    await test.article("bad", 40);

    // Proposal 1: created -> queued -> cancel succeeds -> cancelling again conflicts.
    const p1 = await run(createProposal.run(test.deps, { factoryId: "news" }));
    expect(p1.status).toBe("queued");
    const cancelled = await run(cancelProposal.run(test.deps, { proposalId: p1.proposalId, reason: "wrong timing" }));
    expect(cancelled.status).toBe("cancelled");
    const cancelAgain = await run(Effect.result(cancelProposal.run(test.deps, { proposalId: p1.proposalId })));
    expect(Result.isFailure(cancelAgain)).toBe(true);
    if (Result.isFailure(cancelAgain)) expect(cancelAgain.failure.code).toBe("conflict");

    // Proposal 2: queued -> collecting (passed, before sweep) -> awaiting_decision (after sweep) -> activated.
    const p2 = await run(createProposal.run(test.deps, { factoryId: "news" }));
    await test.finishProposal(p2.proposalId);

    const collecting = await run(getProposal.run(test.deps, { proposalId: p2.proposalId }));
    expect(collecting.status).toBe("collecting");
    expect(collecting.diagnosis).toBe("The point comes late");
    expect(collecting.instructionsBefore).toBe("Write in Markdown.");
    expect(collecting.instructionsAfter).toBe("Write in Markdown. Lead with the point.");
    expect(collecting.triggeredBy).toBe("operator");

    // Cannot cancel or decide while collecting.
    const cancelCollecting = await run(Effect.result(cancelProposal.run(test.deps, { proposalId: p2.proposalId })));
    expect(Result.isFailure(cancelCollecting)).toBe(true);
    const decideCollecting = await run(Effect.result(decideProposal.run(test.deps, { proposalId: p2.proposalId, decision: "activate" })));
    expect(Result.isFailure(decideCollecting)).toBe(true);

    // Sweep makes the candidate arm -> awaiting_decision.
    await run(sweepProposals(test.deps, new Date()));
    const waiting = await run(getProposal.run(test.deps, { proposalId: p2.proposalId }));
    expect(waiting.status).toBe("awaiting_decision");
    expect(waiting.candidateArm).toMatchObject({ id: `arm_${p2.proposalId}`, status: "candidate", parentArmId: "base" });

    // Decide: activate -> activated; repeat activate -> unchanged (no duplicate events); retire afterwards -> conflict.
    const eventsBefore = () =>
      Number(test.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'bandit_arm_status_changed'`).get()?.["n"]);
    const activated = await run(decideProposal.run(test.deps, { proposalId: p2.proposalId, decision: "activate" }));
    expect(activated).toMatchObject({ ok: true, status: "activated", unchanged: false });
    const countAfterFirst = eventsBefore();
    expect(countAfterFirst).toBe(1);

    const repeatActivate = await run(decideProposal.run(test.deps, { proposalId: p2.proposalId, decision: "activate" }));
    expect(repeatActivate).toMatchObject({ ok: true, status: "activated", unchanged: true });
    expect(eventsBefore()).toBe(countAfterFirst);

    const flipToRetire = await run(Effect.result(decideProposal.run(test.deps, { proposalId: p2.proposalId, decision: "retire" })));
    expect(Result.isFailure(flipToRetire)).toBe(true);
    if (Result.isFailure(flipToRetire)) expect(flipToRetire.failure.code).toBe("conflict");

    // Journal pruning: get still works, keeps manifest/arm data, and reports journalPruned.
    await run(pruneClosedRunHistory(test.db.orm, { now: new Date(Date.now() + 100 * 86_400_000), retainDays: 30, batchSize: 50 }));
    const afterPrune = await run(getProposal.run(test.deps, { proposalId: p2.proposalId }));
    expect(afterPrune.status).toBe("activated");
    expect(afterPrune.journalPruned).toBe(true);
    expect(afterPrune.prunedFields).toContain("journal");
    expect(afterPrune.diagnosis).toBe("The point comes late");
    expect(afterPrune.instructionsBefore).toBe("Write in Markdown.");
    expect(afterPrune.instructionsAfter).toBe("Write in Markdown. Lead with the point.");
    expect(afterPrune.evidence?.traces).toHaveLength(1);

    // List filters by status and paginates with cursor & limit.
    const activatedOnly = await run(listProposals.run(test.deps, { factoryId: "news", status: "activated", limit: 10 }));
    expect(activatedOnly.proposals.map(({ proposalId }) => proposalId)).toEqual([p2.proposalId]);
    const page1 = await run(listProposals.run(test.deps, { factoryId: "news", limit: 1 }));
    expect(page1.proposals).toHaveLength(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await run(listProposals.run(test.deps, { factoryId: "news", cursor: page1.nextCursor ?? undefined, limit: 1 }));
    expect(page2.proposals).toHaveLength(1);
    expect(page2.proposals[0]?.proposalId).not.toBe(page1.proposals[0]?.proposalId);
  });

  // @spec INV-GEPA-018
  it("decide retires a waiting candidate and refuses flipping to activate afterwards", async () => {
    const test = await setup({ enabled: true, maxPerDay: 10 });
    await test.article("bad", 40);
    const created = await run(createProposal.run(test.deps, { factoryId: "news" }));
    await test.finishProposal(created.proposalId);
    await run(sweepProposals(test.deps, new Date()));

    const retired = await run(decideProposal.run(test.deps, { proposalId: created.proposalId, decision: "retire" }));
    expect(retired).toMatchObject({ ok: true, status: "retired", unchanged: false });
    const repeatRetire = await run(decideProposal.run(test.deps, { proposalId: created.proposalId, decision: "retire" }));
    expect(repeatRetire).toMatchObject({ ok: true, status: "retired", unchanged: true });
    const flip = await run(Effect.result(decideProposal.run(test.deps, { proposalId: created.proposalId, decision: "activate" })));
    expect(Result.isFailure(flip)).toBe(true);
    if (Result.isFailure(flip)) expect(flip.failure.code).toBe("conflict");
  });

  it("get reports missing diagnosis and instructionsAfter when journal is pruned on a refused proposal", async () => {
    const test = await setup({ enabled: true, maxPerDay: 10 });
    await test.article("bad", 40);
    const created = await run(createProposal.run(test.deps, { factoryId: "news" }));
    await test.finishProposal(created.proposalId);
    // Remove improve opt-in so sweep refuses candidate creation.
    test.db.raw.exec(`UPDATE factories SET improve_json = NULL WHERE id = 'news'`);
    await run(sweepProposals(test.deps, new Date()));
    await run(pruneClosedRunHistory(test.db.orm, { now: new Date(Date.now() + 100 * 86_400_000), retainDays: 30, batchSize: 50 }));

    const detail = await run(getProposal.run(test.deps, { proposalId: created.proposalId }));
    expect(detail.status).toBe("refused");
    expect(detail.refusalReason).toContain("no longer asks");
    expect(detail.journalPruned).toBe(true);
    expect(detail.prunedFields).toEqual(["journal", "diagnosis", "instructionsAfter"]);
    expect(detail.diagnosis).toBeNull();
    expect(detail.instructionsBefore).toBe("Write in Markdown.");
    expect(detail.instructionsAfter).toBeNull();
  });
});
