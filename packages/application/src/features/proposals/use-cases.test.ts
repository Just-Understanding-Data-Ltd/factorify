/** Proposals as an operator meets them: looked at beforehand, asked for, listed, read, cancelled and decided on. */
import { describe, expect, it } from "@effect/vitest";
import type { FactorifyConfig } from "@factorify/config";
import { pruneClosedRunHistory } from "@domains/factory-runs";
import { failureCode } from "@domains/factory-runs/testing";
import type { VerticalFactorySpec } from "@factorify/sdk/factory-settings";
import { Effect } from "effect";
import { everyRow } from "../../platform/testing";
import { news } from "../../workflows/testing";
import { setBanditArmStatus } from "../bandits/use-cases";
import { cancelProposal, createProposal, decideProposal, getProposal, listProposals, previewProposal } from "./use-cases";

const setup = (gepa: Partial<FactorifyConfig["gepa"]> = {}, over: Partial<VerticalFactorySpec> = {}) => Effect.gen(function* () {
  const test = yield* news({ enabled: true, maxPerDay: 20, ...gepa }, over);
  const { deps } = test;
  const create = (more: { readonly agent?: string; readonly idempotencyKey?: string } = {}) => createProposal.run(deps, { factoryId: "news", ...more });
  const get = (proposalId: string) => getProposal.run(deps, { proposalId });
  const decide = (proposalId: string, decision: "activate" | "retire") => decideProposal.run(deps, { proposalId, decision });
  /** A proposal whose candidate waits for a decision. */
  const answered = () => Effect.gen(function* () {
    const { proposalId } = yield* create();
    yield* test.answer(proposalId);
    yield* test.sweep(new Date());
    return proposalId;
  });
  const forget = () => pruneClosedRunHistory(test.db.orm, { now: new Date(Date.now() + 100 * 86_400_000), retainDays: 30, batchSize: 50 });
  return { ...test, create, get, decide, answered, forget };
});

describe("proposals.preview", () => {
  // @spec INV-GEPA-016
  it.effect("shows what a proposal would be made from, or why there would be none, and writes nothing", () => Effect.gen(function* () {
    const test = yield* setup(
      {},
      {
        reward: { scoreWeight: 0, metrics: [{ metric: "stayed_pct", weight: 1, fullMarkAt: 100 }] },
        improve: { agents: ["writer"], keep: ["Name every source"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
      },
    );
    const preview = () => previewProposal.run(test.deps, { factoryId: "news" });
    for (const id of ["r1", "r2", "r3", "r4"]) yield* test.article(id, 90);
    yield* test.measure("r1", "stayed_pct", 20);
    yield* test.measure("r2", "stayed_pct", 50);
    yield* test.measure("r3", "stayed_pct", 60);
    const tooFew = everyRow(test.db);
    const message = '3 of 4 runs measured for arm "base"';
    expect(yield* preview()).toEqual({ ok: true, canPropose: false, cohortSize: 3, refusal: { code: "conflict", message, later: true } });
    expect(yield* failureCode(createProposal.run(test.deps, { factoryId: "news" }))).toBe("conflict");
    expect(everyRow(test.db)).toEqual(tooFew);

    yield* test.measure("r4", "stayed_pct", 90);
    const enough = everyRow(test.db);
    const shown = yield* preview();
    expect(shown).toMatchObject({
      canPropose: true,
      mode: "reward",
      cohortSize: 4,
      traces: [{ runId: "r1", problem: "low measured reward (0.2): stayed_pct 20 (median 55)" }],
      goodExamples: [{ runId: "r4", feedback: "high measured reward (0.9): stayed_pct 90 (median 55)" }],
    });
    expect(everyRow(test.db)).toEqual(enough);

    const { payload } = test.inputOf((yield* test.create()).proposalId);
    const { targetFactoryId: factoryId, learnFrom: mode, ...sent } = payload;
    expect(shown).toMatchObject({ factoryId, mode, ...sent });
  }));

  // @spec INV-GEPA-016
  it.effect.each([
    { why: "GEPA is off", gepa: { enabled: false }, target: { factoryId: "news" }, refusal: { code: "bad_request", later: false } },
    { why: "there is no such factory", gepa: {}, target: { factoryId: "nothing" }, refusal: { code: "not_found", later: false } },
    { why: "the agent may not be improved", gepa: {}, target: { factoryId: "news", agent: "critic" }, refusal: { code: "bad_request", later: false } },
    { why: "there is no such arm", gepa: {}, target: { factoryId: "news", parentArmId: "nowhere" }, refusal: { code: "not_found", later: false } },
    { why: "there is nothing to learn from", score: 90, gepa: {}, target: { factoryId: "news" }, refusal: { code: "bad_request", later: false } },
    { why: "the day's limit is reached", gepa: { maxPerDay: 0 }, target: { factoryId: "news" }, refusal: { code: "conflict", later: true } },
  ])("refuses as proposals.create does when $why", ({ gepa, score = 40, target, refusal }) => Effect.gen(function* () {
    const { deps, article } = yield* setup(gepa);
    yield* article("r1", score);
    expect(yield* previewProposal.run(deps, target)).toMatchObject({ canPropose: false, refusal });
    expect(yield* failureCode(createProposal.run(deps, target))).toBe(refusal.code);
  }));
});

describe("proposals.create", () => {
  // @spec INV-GEPA-017
  it.effect("gives the first proposal again for the same key and request, however often and at once", () => Effect.gen(function* () {
    const test = yield* setup({ maxPerDay: 1 });
    yield* test.article("bad", 40);
    const asked = yield* Effect.forEach([1, 2, 3], () => test.create({ idempotencyKey: "monday" }), { concurrency: "unbounded" });
    const [first] = asked;
    expect(new Set(asked.map(({ proposalId }) => proposalId)).size).toBe(1);
    expect(asked.map(({ created }) => created).sort()).toEqual([false, false, true]);
    // The day's only proposal is under way, which would refuse a new one.
    expect(yield* test.create({ idempotencyKey: " monday " })).toMatchObject({ proposalId: first?.proposalId, created: false, learntFromRuns: 1, cohortSize: null });
    expect(test.proposals()).toBe(1);
    expect(test.events("run_created").filter(({ run_id }) => run_id === first?.proposalId)).toHaveLength(1);
  }));

  // @spec INV-GEPA-017
  it.effect("refuses a key that stands for another request, and an empty one", () => Effect.gen(function* () {
    const test = yield* setup();
    yield* test.article("bad", 40);
    yield* test.create({ idempotencyKey: "monday" });
    const asking = (request: Parameters<typeof createProposal.run>[1]) => failureCode(createProposal.run(test.deps, request));
    expect(yield* asking({ factoryId: "news", agent: "writer", idempotencyKey: "monday" })).toBe("conflict");
    expect(yield* asking({ factoryId: "news", parentArmId: "base", idempotencyKey: "monday" })).toBe("conflict");
    expect(yield* asking({ factoryId: "other", idempotencyKey: "monday" })).toBe("conflict");
    expect(yield* asking({ factoryId: "news", idempotencyKey: " " })).toBe("bad_request");
    expect(test.proposals()).toBe(1);
  }));
});

describe("proposals.get and proposals.list", () => {
  // @spec INV-GEPA-015
  it.effect("follow a proposal from the queue to the decision about its arm", () => Effect.gen(function* () {
    const test = yield* setup();
    yield* test.article("bad", 40, { evidence: "The point is in the last line" });
    const { proposalId } = yield* test.create();
    expect(yield* test.get(proposalId)).toMatchObject({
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

    yield* test.answer(proposalId);
    const answer = { diagnosis: "The point comes late", instructionsAfter: "Write in Markdown. Lead with the point." };
    expect(yield* test.get(proposalId)).toMatchObject({ status: "collecting", ...answer, candidateArm: null, notice: null });
    yield* test.sweep(new Date());
    const candidateArm = { id: `arm_${proposalId}`, status: "candidate", parentArmId: "base", trials: 0 };
    expect(yield* test.get(proposalId)).toMatchObject({ status: "awaiting_decision", ...answer, candidateArm });
    yield* test.decide(proposalId, "activate");
    expect(yield* test.get(proposalId)).toMatchObject({ status: "activated", ...answer, candidateArm: { ...candidateArm, status: "active" } });
  }));

  // @spec INV-GEPA-015
  it.effect("say that a proposal was refused, and why, when its answer became no arm", () => Effect.gen(function* () {
    const test = yield* setup();
    yield* test.article("bad", 40);
    const { proposalId } = yield* test.create();
    yield* test.answer(proposalId);
    test.db.raw.exec(`UPDATE factories SET improve_json = NULL WHERE id = 'news'`);
    yield* test.sweep(new Date());
    const refusalReason = '"news" no longer asks for improvements to "writer"';
    expect(yield* test.get(proposalId)).toMatchObject({ status: "refused", refusalReason, diagnosis: "The point comes late", prunedFields: [] });

    yield* test.forget();
    const prunedFields = ["journal", "diagnosis", "instructionsAfter"];
    expect(yield* test.get(proposalId)).toMatchObject({ status: "refused", refusalReason, journalPruned: true, prunedFields, diagnosis: null, instructionsBefore: "Write in Markdown.", instructionsAfter: null });
  }));

  it.effect("keep all but the journal once the history of the run is deleted, because the arm has the answer", () => Effect.gen(function* () {
    const test = yield* setup();
    yield* test.article("bad", 40);
    const proposalId = yield* test.answered();
    const before = yield* test.get(proposalId);
    yield* test.forget();
    expect(yield* test.get(proposalId)).toEqual({ ...before, journalPruned: true, prunedFields: ["journal"] });
  }));

  // @spec INV-GEPA-015
  it.effect("list the newest first, a page at a time, also when only those with one status are wanted", () => Effect.gen(function* () {
    const test = yield* setup();
    yield* test.article("bad", 40);
    const cancelled = () => Effect.gen(function* () {
      const { proposalId } = yield* test.create();
      yield* cancelProposal.run(test.deps, { proposalId });
      return proposalId;
    });
    const one = yield* cancelled();
    const two = yield* test.answered();
    const three = yield* cancelled();
    const pages = (filter: { readonly status?: "cancelled" | "awaiting_decision" | "refused"; readonly factoryId?: string } = {}) => Effect.gen(function* () {
      const ids: Array<ReadonlyArray<string>> = [];
      for (let cursor: string | undefined; ; ) {
        const page = yield* listProposals.run(test.deps, { ...filter, cursor, limit: 1 });
        ids.push(page.proposals.map(({ proposalId }) => proposalId));
        expect(page.hasMore).toBe(page.nextCursor !== null);
        if (page.nextCursor === null) return ids;
        cursor = page.nextCursor;
      }
    });
    expect(yield* pages()).toEqual([[three], [two], [one]]);
    expect(yield* pages({ status: "cancelled" })).toEqual([[three], [one]]);
    expect(yield* pages({ status: "awaiting_decision", factoryId: "news" })).toEqual([[two]]);
    expect(yield* pages({ status: "refused" })).toEqual([[]]);
    expect(yield* pages({ factoryId: "other" })).toEqual([[]]);
    const { proposals } = yield* listProposals.run(test.deps, { status: "awaiting_decision", limit: 25 });
    expect(proposals).toMatchObject([{ proposalId: two, factoryId: "news", agent: "writer", candidateArmId: `arm_${two}`, candidateArmStatus: "candidate" }]);
  }));
});

describe("proposals.cancel", () => {
  it.effect("ends one that waits, asks the worker of one that runs, and refuses any other", () => Effect.gen(function* () {
    const test = yield* setup();
    yield* test.article("bad", 40);
    const cancel = (proposalId: string) => cancelProposal.run(test.deps, { proposalId, reason: "Wrong time" });
    const waiting = yield* test.create();
    expect(yield* cancel(waiting.proposalId)).toMatchObject({ status: "cancelled", cancelStatus: "cancelled", duplicate: false });
    expect(yield* failureCode(cancel(waiting.proposalId))).toBe("conflict");

    const running = yield* test.create();
    yield* test.register("gepa", { workflows: ["factorify-gepa@1"] });
    const attempt = yield* test.take(running.proposalId, "gepa");
    expect(yield* cancel(running.proposalId)).toMatchObject({ status: "running", cancelStatus: "cancel_requested", duplicate: false });
    expect(yield* cancel(running.proposalId)).toMatchObject({ status: "running", duplicate: true });
    yield* attempt.finish();
    expect(yield* test.get(running.proposalId)).toMatchObject({ status: "cancelled" });

    const audit = test.db.raw.prepare(`SELECT action, resource_id FROM audit_log WHERE resource_type = 'gepa' AND action LIKE 'run.%' ORDER BY rowid`).all();
    expect(audit).toEqual([
      { action: "run.cancelled", resource_id: waiting.proposalId },
      { action: "run.cancel_requested", resource_id: running.proposalId },
    ]);
  }));

  it.effect("knows only proposals, so no other run is read, cancelled or decided on as one", () => Effect.gen(function* () {
    const test = yield* setup();
    yield* test.push("mine", "news");
    expect(yield* failureCode(getProposal.run(test.deps, { proposalId: "mine" }))).toBe("not_found");
    expect(yield* failureCode(cancelProposal.run(test.deps, { proposalId: "mine" }))).toBe("not_found");
    expect(yield* failureCode(test.decide("mine", "retire"))).toBe("not_found");
    expect(test.runRow("mine").status).toBe("queued");
  }));
});

describe("proposals.decide", () => {
  // @spec INV-GEPA-018
  it.effect.each([
    { decision: "activate", other: "retire", status: "activated", armStatus: "active" },
    { decision: "retire", other: "activate", status: "retired", armStatus: "retired" },
  ] as const)("can $decision a waiting candidate once, and not $other it afterwards", ({ decision, other, status, armStatus }) => Effect.gen(function* () {
    const test = yield* setup();
    yield* test.article("bad", 40);
    const proposalId = yield* test.answered();
    const armId = `arm_${proposalId}`;
    expect(yield* test.decide(proposalId, decision)).toEqual({ ok: true, proposalId, armId, decision, status, unchanged: false });
    expect(yield* test.decide(proposalId, decision)).toMatchObject({ status, unchanged: true });
    expect(yield* failureCode(test.decide(proposalId, other))).toBe("conflict");
    expect(test.arms().find(({ id }) => id === armId)).toMatchObject({ status: armStatus });
    expect(test.events("bandit_arm_status_changed")).toHaveLength(1);
  }));

  // @spec INV-GEPA-018
  it.effect("waits until there is a candidate, and may be asked again for one that was put back", () => Effect.gen(function* () {
    const test = yield* setup();
    yield* test.article("bad", 40);
    const { proposalId } = yield* test.create();
    expect(yield* failureCode(test.decide(proposalId, "activate"))).toBe("conflict");
    yield* test.answer(proposalId);
    expect(yield* failureCode(test.decide(proposalId, "activate"))).toBe("conflict");
    yield* test.sweep(new Date());
    yield* test.decide(proposalId, "retire");
    yield* setBanditArmStatus.run(test.deps, { armId: `arm_${proposalId}`, status: "candidate" });
    expect(yield* test.decide(proposalId, "activate")).toMatchObject({ status: "activated", unchanged: false });
  }));
});
