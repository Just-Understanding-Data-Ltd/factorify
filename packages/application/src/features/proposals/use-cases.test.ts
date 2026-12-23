/** Proposals as an operator meets them: looked at beforehand, asked for, listed, read, cancelled and decided on. */
import type { FactorifyConfig } from "@factorify/config";
import { pruneClosedRunHistory } from "@domains/factory-runs";
import { failureCode } from "@domains/factory-runs/testing";
import type { VerticalFactorySpec } from "@factorify/sdk/factory-settings";
import { run } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { news } from "../../workflows/testing";
import { setBanditArmStatus } from "../bandits/use-cases";
import { cancelProposal, createProposal, decideProposal, getProposal, listProposals, previewProposal } from "./use-cases";

const setup = async (gepa: Partial<FactorifyConfig["gepa"]> = {}, over: Partial<VerticalFactorySpec> = {}) => {
  const test = await news({ enabled: true, maxPerDay: 20, ...gepa }, over);
  const { deps } = test;
  /** Every row of every table, by which a test sees that nothing was written. */
  const written = () =>
    test.db.raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all()
      .map(({ name }) => [name, test.db.raw.prepare(`SELECT * FROM "${String(name)}"`).all()]);
  const create = (more: { readonly agent?: string; readonly idempotencyKey?: string } = {}) => run(createProposal.run(deps, { factoryId: "news", ...more }));
  const get = (proposalId: string) => run(getProposal.run(deps, { proposalId }));
  const decide = (proposalId: string, decision: "activate" | "retire") => decideProposal.run(deps, { proposalId, decision });
  /** A proposal whose candidate waits for a decision. */
  const answered = async () => {
    const { proposalId } = await create();
    await test.answer(proposalId);
    await test.sweep(new Date());
    return proposalId;
  };
  const forget = () => run(pruneClosedRunHistory(test.db.orm, { now: new Date(Date.now() + 100 * 86_400_000), retainDays: 30, batchSize: 50 }));
  return { ...test, written, create, get, decide, answered, forget };
};

describe("proposals.preview", () => {
  // @spec INV-GEPA-016
  it("shows what a proposal would be made from, or why there would be none, and writes nothing", async () => {
    const test = await setup(
      {},
      {
        reward: { scoreWeight: 0, metrics: [{ metric: "stayed_pct", weight: 1, fullMarkAt: 100 }] },
        improve: { agents: ["writer"], keep: ["Name every source"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
      },
    );
    const preview = () => run(previewProposal.run(test.deps, { factoryId: "news" }));
    for (const id of ["r1", "r2", "r3", "r4"]) await test.article(id, 90);
    await test.measure("r1", "stayed_pct", 20);
    await test.measure("r2", "stayed_pct", 50);
    await test.measure("r3", "stayed_pct", 60);
    const tooFew = test.written();
    const message = '3 of 4 runs measured for arm "base"';
    expect(await preview()).toEqual({ ok: true, canPropose: false, cohortSize: 3, refusal: { code: "conflict", message, later: true } });
    expect(await failureCode(createProposal.run(test.deps, { factoryId: "news" }))).toBe("conflict");
    expect(test.written()).toEqual(tooFew);

    await test.measure("r4", "stayed_pct", 90);
    const enough = test.written();
    const shown = await preview();
    expect(shown).toMatchObject({
      canPropose: true,
      mode: "reward",
      cohortSize: 4,
      traces: [{ runId: "r1", problem: "low measured reward (0.2): stayed_pct 20 (median 55)" }],
      goodExamples: [{ runId: "r4", feedback: "high measured reward (0.9): stayed_pct 90 (median 55)" }],
    });
    expect(test.written()).toEqual(enough);

    const { payload } = test.inputOf((await test.create()).proposalId);
    const { targetFactoryId: factoryId, learnFrom: mode, ...sent } = payload;
    expect(shown).toMatchObject({ factoryId, mode, ...sent });
  });

  // @spec INV-GEPA-016
  it.each([
    { why: "GEPA is off", gepa: { enabled: false }, target: { factoryId: "news" }, refusal: { code: "bad_request", later: false } },
    { why: "there is no such factory", gepa: {}, target: { factoryId: "nothing" }, refusal: { code: "not_found", later: false } },
    { why: "the agent may not be improved", gepa: {}, target: { factoryId: "news", agent: "critic" }, refusal: { code: "bad_request", later: false } },
    { why: "there is no such arm", gepa: {}, target: { factoryId: "news", parentArmId: "nowhere" }, refusal: { code: "not_found", later: false } },
    { why: "there is nothing to learn from", score: 90, gepa: {}, target: { factoryId: "news" }, refusal: { code: "bad_request", later: false } },
    { why: "the day's limit is reached", gepa: { maxPerDay: 0 }, target: { factoryId: "news" }, refusal: { code: "conflict", later: true } },
  ])("refuses as proposals.create does when $why", async ({ gepa, score = 40, target, refusal }) => {
    const { deps, article } = await setup(gepa);
    await article("r1", score);
    expect(await run(previewProposal.run(deps, target))).toMatchObject({ canPropose: false, refusal });
    expect(await failureCode(createProposal.run(deps, target))).toBe(refusal.code);
  });
});

describe("proposals.create", () => {
  // @spec INV-GEPA-017
  it("gives the first proposal again for the same key and request, however often and at once", async () => {
    const test = await setup({ maxPerDay: 1 });
    await test.article("bad", 40);
    const asked = await Promise.all([1, 2, 3].map(() => test.create({ idempotencyKey: "monday" })));
    const [first] = asked;
    expect(new Set(asked.map(({ proposalId }) => proposalId)).size).toBe(1);
    expect(asked.map(({ created }) => created).sort()).toEqual([false, false, true]);
    // The day's only proposal is under way, which would refuse a new one.
    expect(await test.create({ idempotencyKey: " monday " })).toMatchObject({ proposalId: first?.proposalId, created: false, learntFromRuns: 1, cohortSize: null });
    expect(test.proposals()).toBe(1);
    expect(test.events("run_created").filter(({ run_id }) => run_id === first?.proposalId)).toHaveLength(1);
  });

  // @spec INV-GEPA-017
  it("refuses a key that stands for another request, and an empty one", async () => {
    const test = await setup();
    await test.article("bad", 40);
    await test.create({ idempotencyKey: "monday" });
    const asking = (request: Parameters<typeof createProposal.run>[1]) => failureCode(createProposal.run(test.deps, request));
    expect(await asking({ factoryId: "news", agent: "writer", idempotencyKey: "monday" })).toBe("conflict");
    expect(await asking({ factoryId: "news", parentArmId: "base", idempotencyKey: "monday" })).toBe("conflict");
    expect(await asking({ factoryId: "other", idempotencyKey: "monday" })).toBe("conflict");
    expect(await asking({ factoryId: "news", idempotencyKey: " " })).toBe("bad_request");
    expect(test.proposals()).toBe(1);
  });
});

describe("proposals.get and proposals.list", () => {
  // @spec INV-GEPA-015
  it("follow a proposal from the queue to the decision about its arm", async () => {
    const test = await setup();
    await test.article("bad", 40, { evidence: "The point is in the last line" });
    const { proposalId } = await test.create();
    expect(await test.get(proposalId)).toMatchObject({
      status: "queued",
      factoryId: "news",
      agent: "writer",
      parentArmId: "base",
      triggeredBy: "operator",
      evidence: { mode: "score", traces: [{ runId: "bad" }], goodExamples: [], keep: ["Clear to read", "Name every source"] },
      diagnosis: null,
      instructionsBefore: "Write in Markdown.",
      instructionsAfter: null,
      candidateArm: null,
      notice: 'No online worker can ask "claude", so it waits until one can',
    });

    await test.answer(proposalId);
    const answer = { diagnosis: "The point comes late", instructionsAfter: "Write in Markdown. Lead with the point." };
    expect(await test.get(proposalId)).toMatchObject({ status: "collecting", ...answer, candidateArm: null, notice: null });
    await test.sweep(new Date());
    const candidateArm = { id: `arm_${proposalId}`, status: "candidate", parentArmId: "base", trials: 0 };
    expect(await test.get(proposalId)).toMatchObject({ status: "awaiting_decision", ...answer, candidateArm });
    await run(test.decide(proposalId, "activate"));
    expect(await test.get(proposalId)).toMatchObject({ status: "activated", ...answer, candidateArm: { ...candidateArm, status: "active" } });
  });

  // @spec INV-GEPA-015
  it("say that a proposal was refused, and why, when its answer became no arm", async () => {
    const test = await setup();
    await test.article("bad", 40);
    const { proposalId } = await test.create();
    await test.answer(proposalId);
    test.db.raw.exec(`UPDATE factories SET improve_json = NULL WHERE id = 'news'`);
    await test.sweep(new Date());
    const refusalReason = '"news" no longer asks for improvements to "writer"';
    expect(await test.get(proposalId)).toMatchObject({ status: "refused", refusalReason, diagnosis: "The point comes late", prunedFields: [] });

    await test.forget();
    const prunedFields = ["journal", "diagnosis", "instructionsAfter"];
    expect(await test.get(proposalId)).toMatchObject({ status: "refused", refusalReason, journalPruned: true, prunedFields, diagnosis: null, instructionsBefore: "Write in Markdown.", instructionsAfter: null });
  });

  it("keep all but the journal once the history of the run is deleted, because the arm has the answer", async () => {
    const test = await setup();
    await test.article("bad", 40);
    const proposalId = await test.answered();
    const before = await test.get(proposalId);
    await test.forget();
    expect(await test.get(proposalId)).toEqual({ ...before, journalPruned: true, prunedFields: ["journal"] });
  });

  // @spec INV-GEPA-015
  it("list the newest first, a page at a time, also when only those with one status are wanted", async () => {
    const test = await setup();
    await test.article("bad", 40);
    const cancelled = async () => {
      const { proposalId } = await test.create();
      await run(cancelProposal.run(test.deps, { proposalId }));
      return proposalId;
    };
    const one = await cancelled();
    const two = await test.answered();
    const three = await cancelled();
    const pages = async (filter: { readonly status?: "cancelled" | "awaiting_decision" | "refused"; readonly factoryId?: string } = {}) => {
      const ids: Array<ReadonlyArray<string>> = [];
      for (let cursor: string | undefined; ; ) {
        const page = await run(listProposals.run(test.deps, { ...filter, cursor, limit: 1 }));
        ids.push(page.proposals.map(({ proposalId }) => proposalId));
        expect(page.hasMore).toBe(page.nextCursor !== null);
        if (page.nextCursor === null) return ids;
        cursor = page.nextCursor;
      }
    };
    expect(await pages()).toEqual([[three], [two], [one]]);
    expect(await pages({ status: "cancelled" })).toEqual([[three], [one]]);
    expect(await pages({ status: "awaiting_decision", factoryId: "news" })).toEqual([[two]]);
    expect(await pages({ status: "refused" })).toEqual([[]]);
    expect(await pages({ factoryId: "other" })).toEqual([[]]);
    const { proposals } = await run(listProposals.run(test.deps, { status: "awaiting_decision", limit: 25 }));
    expect(proposals).toMatchObject([{ proposalId: two, factoryId: "news", agent: "writer", candidateArmId: `arm_${two}`, candidateArmStatus: "candidate" }]);
  });
});

describe("proposals.cancel", () => {
  it("ends one that waits, asks the worker of one that runs, and refuses any other", async () => {
    const test = await setup();
    await test.article("bad", 40);
    const cancel = (proposalId: string) => cancelProposal.run(test.deps, { proposalId, reason: "Wrong time" });
    const waiting = await test.create();
    expect(await run(cancel(waiting.proposalId))).toMatchObject({ status: "cancelled", cancelStatus: "cancelled", duplicate: false });
    expect(await failureCode(cancel(waiting.proposalId))).toBe("conflict");

    const running = await test.create();
    await run(test.register("gepa", { workflows: ["factorify-gepa@1"] }));
    const attempt = await run(test.take(running.proposalId, "gepa"));
    expect(await run(cancel(running.proposalId))).toMatchObject({ status: "running", cancelStatus: "cancel_requested", duplicate: false });
    expect(await run(cancel(running.proposalId))).toMatchObject({ status: "running", duplicate: true });
    await run(attempt.finish());
    expect(await test.get(running.proposalId)).toMatchObject({ status: "cancelled" });

    const audit = test.db.raw.prepare(`SELECT action, resource_id FROM audit_log WHERE resource_type = 'gepa' AND action LIKE 'run.%' ORDER BY rowid`).all();
    expect(audit).toEqual([
      { action: "run.cancelled", resource_id: waiting.proposalId },
      { action: "run.cancel_requested", resource_id: running.proposalId },
    ]);
  });

  it("knows only proposals, so no other run is read, cancelled or decided on as one", async () => {
    const test = await setup();
    await run(test.push("mine", "news"));
    expect(await failureCode(getProposal.run(test.deps, { proposalId: "mine" }))).toBe("not_found");
    expect(await failureCode(cancelProposal.run(test.deps, { proposalId: "mine" }))).toBe("not_found");
    expect(await failureCode(test.decide("mine", "retire"))).toBe("not_found");
    expect(test.runRow("mine").status).toBe("queued");
  });
});

describe("proposals.decide", () => {
  // @spec INV-GEPA-018
  it.each([
    { decision: "activate", other: "retire", status: "activated", armStatus: "active" },
    { decision: "retire", other: "activate", status: "retired", armStatus: "retired" },
  ] as const)("can $decision a waiting candidate once, and not $other it afterwards", async ({ decision, other, status, armStatus }) => {
    const test = await setup();
    await test.article("bad", 40);
    const proposalId = await test.answered();
    const armId = `arm_${proposalId}`;
    expect(await run(test.decide(proposalId, decision))).toEqual({ ok: true, proposalId, armId, decision, status, unchanged: false });
    expect(await run(test.decide(proposalId, decision))).toMatchObject({ status, unchanged: true });
    expect(await failureCode(test.decide(proposalId, other))).toBe("conflict");
    expect(test.arms().find(({ id }) => id === armId)).toMatchObject({ status: armStatus });
    expect(test.events("bandit_arm_status_changed")).toHaveLength(1);
  });

  // @spec INV-GEPA-018
  it("waits until there is a candidate, and may be asked again for one that was put back", async () => {
    const test = await setup();
    await test.article("bad", 40);
    const { proposalId } = await test.create();
    expect(await failureCode(test.decide(proposalId, "activate"))).toBe("conflict");
    await test.answer(proposalId);
    expect(await failureCode(test.decide(proposalId, "activate"))).toBe("conflict");
    await test.sweep(new Date());
    await run(test.decide(proposalId, "retire"));
    await run(setBanditArmStatus.run(test.deps, { armId: `arm_${proposalId}`, status: "candidate" }));
    expect(await run(test.decide(proposalId, "activate"))).toMatchObject({ status: "activated", unchanged: false });
  });
});
