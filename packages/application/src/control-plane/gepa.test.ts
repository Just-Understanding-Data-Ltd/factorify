/** Proposals on a real control plane: what they learn from, what limits them, and the arm they end as. */
import { defaultFactorifyConfig, mergeFactorifyConfig, type FactorifyConfig } from "@tx-agent-kit/config";
import { ACCEPTED_STEP, PROPOSAL_FACTORY_ID, ProposalInput } from "@tx-agent-kit/optimizer";
import { Effect, Result, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { requestProposal, sweepProposals } from "./gepa";
import { registerVerticalPlugin } from "./plugins";
import { factory, failed, ok, openWorkflowTest, type WorkflowTest } from "./run-workflow/testing";
import type { VerticalFactorySpec } from "./schemas";
import { listBandits, setBanditArmStatus, triggerGepa } from "./use-cases/bandits";
import { createAnnotation } from "./use-cases/annotations";
import { resolveApproval } from "./use-cases/approvals";
import { cancelRun } from "./use-cases/run-control";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const NOW = new Date();

const open: Array<WorkflowTest> = [];
afterEach(() => {
  for (const test of open.splice(0)) test.close();
});

const agents = [{ name: "writer", instructions: "Write in Markdown." }, { name: "critic" }];

/** The factory `news`, whose writer may be improved, with one active arm. */
const news = async (gepa: Partial<FactorifyConfig["gepa"]> = { enabled: true }, over: Partial<VerticalFactorySpec> = {}) => {
  const test = await run(openWorkflowTest(mergeFactorifyConfig({ gepa, alerts: { andonConsecutiveFailures: 100 } })));
  open.push(test);
  const load = (more: Partial<VerticalFactorySpec> = over) =>
    run(
      registerVerticalPlugin(test.db, {
        id: "news",
        name: "News",
        version: "1",
        rubrics: [{ id: "news-rubric", name: "R", version: "1", passThreshold: 80, criteriaJson: JSON.stringify([{ id: "clear", label: "Clear to read", weight: 1, hardBlocker: false }]) }],
        factories: [factory("news", { defaultRubricId: "news-rubric", approvalMode: "auto_approve", agents, improve: { agents: ["writer"], keep: ["Name every source"] }, ...more })],
        arms: [{ id: "base", factoryId: "news", slug: "base", status: "active", configJson: '{"tone":"dry","agents":{"critic":{"reasoning":"low"}}}' }],
      }),
    );
  await load();

  /** A run of `news` in which the writer answers `text` and a judge gives its verdict. */
  const article = async (runId: string, score: number, more: { readonly evidence?: string; readonly text?: string; readonly error?: string; readonly retryable?: boolean } = {}) => {
    await run(test.push(runId, "news"));
    const attempt = await run(test.take(runId));
    await run(attempt.startStep("draft"));
    await run(
      attempt.finishStep("draft", ok({ value: more.text ?? `Text of ${runId}`, thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), {
        agents: [{ agent: "writer", instanceId: "claude" }],
      }),
    );
    if (more.error !== undefined) {
      await run(attempt.startStep("shoot"));
      await run(attempt.finishStep("shoot", failed(more.error), more.retryable ? { retryable: true } : {}));
      await run(attempt.finish(failed(more.error)));
      return;
    }
    const passed = score >= 80;
    const criteria = [
      { id: "clear", score, passed, evidence: more.evidence ?? `Evidence of ${runId}` },
      { id: "short", score: 100, passed: true, evidence: "It is short" },
    ];
    await run(attempt.startStep("check", "eval"));
    await run(attempt.finishStep("check", ok({ score, blockers: 0, note: "A note", passed, criteria }), { kind: "eval", score, blockers: 0 }));
    await run(attempt.finish());
  };
  const ask = (more: { readonly parentArmId?: string; readonly agent?: string } = {}, now = NOW) =>
    run(Effect.result(requestProposal(test.deps, { factoryId: "news", actor: "operator", now, ...more })));
  const refused = async (more?: Parameters<typeof ask>[0], now?: Date) => {
    const asked = await ask(more, now);
    return Result.isFailure(asked) ? asked.failure.message : `asked: ${asked.success.runId}`;
  };
  const asked = async (more?: Parameters<typeof ask>[0], now?: Date) => {
    const made = await ask(more, now);
    if (Result.isFailure(made)) throw new Error(made.failure.message);
    return made.success;
  };
  const inputOf = (runId: string) =>
    Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ payload: ProposalInput, runConfigSha256: Schema.String })))(test.runRow(runId).manifest_json);
  /** Carry a proposal run out, with this answer. */
  const answer = async (runId: string, instructions = "Write in Markdown. Lead with the point.") => {
    await run(test.register("gepa", { workflows: ["factorify-gepa@1"] }));
    const attempt = await run(test.take(runId, "gepa"));
    const proposal = { diagnosis: "The point comes late", instructions };
    await run(attempt.step(ACCEPTED_STEP, proposal));
    expect(await run(attempt.finish(ok(proposal)))).toBe("passed");
  };
  const sweep = (now = NOW) => run(sweepProposals(test.deps, now));
  const arms = () => test.db.raw.prepare(`SELECT * FROM bandit_arms WHERE factory_id = 'news' ORDER BY rowid`).all();
  const proposals = () => Number(test.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs WHERE factory_id = ?`).get(PROPOSAL_FACTORY_ID)?.["n"]);
  const events = (type: string) => test.db.raw.prepare(`SELECT run_id, factory_id, payload_json FROM factory_events WHERE event_type = ? ORDER BY rowid`).all(type);
  return { ...test, load, article, ask, asked, refused, inputOf, answer, sweep, arms, proposals, events };
};

describe("asking for a proposal", () => {
  // @spec INV-GEPA-001
  it("does nothing while it is off: no run, no factory, no arm, and it says what to switch on", async () => {
    const off = await news(defaultFactorifyConfig.gepa);
    await off.article("r1", 40);
    const before = off.db.raw.prepare(`SELECT (SELECT COUNT(*) FROM factories) AS f, (SELECT COUNT(*) FROM queues) AS q, (SELECT COUNT(*) FROM factory_events) AS e`).get();
    expect(await off.refused()).toMatch(/Set enabled = true under \[gepa\] in config\.toml/);
    await off.sweep();
    expect(off.db.raw.prepare(`SELECT (SELECT COUNT(*) FROM factories) AS f, (SELECT COUNT(*) FROM queues) AS q, (SELECT COUNT(*) FROM factory_events) AS e`).get()).toEqual(before);
    expect(off.proposals()).toBe(0);
    expect(off.arms()).toHaveLength(1);
    const { gepa } = await run(listBandits.run(off.deps, {}));
    expect(gepa.enabled).toBe(false);
    expect(gepa.howToEnable).toContain("[gepa]");
  });

  // @spec INV-GEPA-001
  it("refuses a factory that did not opt in, and an agent it did not name, and says what to add", async () => {
    const test = await news({ enabled: true }, {});
    await test.article("r1", 40);
    expect(await test.refused({ agent: "critic" })).toMatch(/improve\.agents of "news" does not list "critic"\. It lists: writer/);
    expect(await test.refused({ parentArmId: "nobody" })).toMatch(/no arm "nobody"/);
    expect(await run(requestProposal(test.deps, { factoryId: "fac", actor: "operator", now: NOW }).pipe(Effect.flip, Effect.map(({ message }) => message)))).toMatch(/Add improve: \{ agents/);
    // Its own factory has no `improve`, so it never works on itself.
    expect(await run(requestProposal(test.deps, { factoryId: PROPOSAL_FACTORY_ID, actor: "operator", now: NOW }).pipe(Effect.flip, Effect.map(({ message }) => message)))).toMatch(/has not opted in/);
    expect(test.proposals()).toBe(0);
  });

  it("refuses a proposer that cannot answer before anything is spent", async () => {
    const nobody = await news({ enabled: true, provider: "nobody" });
    expect(await nobody.refused()).toMatch(/"nobody" is not one of the providers/);
    const level = await news({ enabled: true, reasoning: "extreme" });
    expect(await level.refused()).toMatch(/\[gepa\] in config\.toml cannot be used/);
  });

  it("freezes in its input what the arm says now, what must stay, and who proposes", async () => {
    const test = await news({ enabled: true, model: "opus", reasoning: "high" });
    await test.article("bad", 40, { evidence: "The point is in the last line", text: "Long story" });
    await test.article("good", 95, { text: "Short and clear" });
    const { runId, ...made } = await test.asked();
    expect(made).toEqual({ factoryId: "news", parentArmId: "base", agent: "writer", learntFromRuns: 1 });
    const { payload, runConfigSha256 } = test.inputOf(runId);
    const [trace] = payload.traces;
    expect(trace?.error).toContain("pass mark is 80");
    expect(payload).toEqual({
      targetFactoryId: "news",
      parentArmId: "base",
      agent: "writer",
      instructions: "Write in Markdown.",
      keep: ["Clear to read", "Name every source"],
      traces: [{ runId: "bad", title: "bad", problem: "below the pass mark", score: 40, findings: ["clear (40): The point is in the last line"], notes: [], error: trace?.error, output: "Long story" }],
      goodExamples: [{ runId: "good", title: "good", output: "Short and clear" }],
      proposer: { instanceId: "claude", model: "opus", reasoning: "high" },
    });
    expect(runConfigSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(test.runRow(runId).status).toBe("queued");
  });

  // @spec INV-GEPA-005
  it("counts for no bandit", async () => {
    const test = await news();
    await test.article("bad", 40);
    const before = test.arms();
    await test.answer((await test.asked()).runId);
    expect(test.arms()).toEqual(before);
    expect(test.db.raw.prepare(`SELECT COUNT(*) AS n FROM bandit_arms WHERE factory_id = ?`).get(PROPOSAL_FACTORY_ID)).toMatchObject({ n: 0 });
  });
});

describe("what a proposal learns from", () => {
  it("learns from work that was turned down, sent back or marked bad, and not from crashes and limits", async () => {
    const test = await news({ enabled: true, maxTraces: 20 });
    await test.article("judged", 40);
    await test.article("gate", 0, { error: "too_many_words" });
    await test.article("marked", 90);
    await run(createAnnotation.run(test.deps, { runId: "marked", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Wrong tone", tags: ["tone"] }));
    await test.article("overruled", 50);
    await run(createAnnotation.run(test.deps, { runId: "overruled", factoryId: "news", verdict: "good", reviewer: "sam" }));
    await test.article("crash", 0, { error: "defect" });
    await test.article("limit", 0, { error: "provider_rate_limit_claude" });
    await test.article("exit", 0, { error: "command_exit_1" });
    await test.article("fine", 90);
    const { payload } = test.inputOf((await test.asked()).runId);
    const problems = Object.fromEntries(payload.traces.map((trace) => [trace.runId, trace.problem]));
    expect(problems).toEqual({ judged: "below the pass mark", gate: "failed", marked: "marked bad by a person" });
    expect(payload.traces.find(({ runId }) => runId === "marked")?.notes).toEqual(["Wrong tone #tone"]);
    expect(payload.traces.find(({ runId }) => runId === "gate")).toMatchObject({ error: "too_many_words", output: "Text of gate" });
    expect(payload.goodExamples.map(({ runId }) => runId)).toEqual(["fine"]);
  });

  it("shows the version a reviewer sent back, with the reviewer's note", async () => {
    const test = await news();
    await run(test.push("r1", "news"));
    const by = { agents: [{ agent: "writer", instanceId: "claude" }] };
    const first = await run(test.take("r1"));
    await run(first.startStep("draft"));
    await run(first.finishStep("draft", ok({ value: "First", thread: {} }), by));
    await test.load({ approvalMode: "needs_human_approve" });
    await run(first.ask({ kind: "review", name: "approve", rewindTo: "draft" }));
    await run(first.waitFor("approve"));
    await run(resolveApproval.run(test.deps, { approvalId: await run(test.gate("r1", "approve")), decision: "rewind", reviewer: "sam", note: "Say who said so" }));
    const second = await run(test.take("r1"));
    await run(second.startStep("draft"));
    await run(second.finishStep("draft", ok({ value: "Second", thread: {} }), by));
    await run(second.finish());
    const { payload } = test.inputOf((await test.asked()).runId);
    expect(payload.traces).toMatchObject([{ problem: "sent back by a reviewer", notes: ["Say who said so"], output: "First" }]);
  });

  it("refuses when there is nothing to learn from, and spends nothing", async () => {
    const test = await news();
    expect(await test.refused()).toMatch(/nothing to learn from/);
    await test.article("fine", 95);
    await test.article("limit", 0, { error: "provider_rate_limit_claude" });
    expect(await test.refused()).toMatch(/nothing to learn from/);
    expect(test.proposals()).toBe(0);
  });

  it("takes no more runs and no more text than it may", async () => {
    const test = await news({ enabled: true, maxTraces: 3 });
    const long = "x".repeat(50_000);
    for (const runId of ["r1", "r2", "r3", "r4"]) await test.article(runId, 10, { evidence: long, text: long });
    const { payload } = test.inputOf((await test.asked()).runId);
    expect(payload.traces).toHaveLength(3);
    expect(payload.traces.every((trace) => JSON.stringify(trace).length <= 5_000)).toBe(true);
  });
});

describe("what limits proposals", () => {
  // @spec INV-GEPA-004
  it("makes one at a time for a factory, and no more than a UTC day allows, however many ask at once", async () => {
    const test = await news({ enabled: true, maxPerDay: 2 });
    await test.article("bad", 40);
    const day = (iso: string) => new Date(iso);
    const together = await Promise.all([1, 2, 3].map(() => test.refused({}, day("2026-03-01T22:00:00Z"))));
    expect(together.filter((said) => said.startsWith("asked"))).toHaveLength(1);
    expect(together.filter((said) => said.includes("under way already"))).toHaveLength(2);
    const other = factory("other", { defaultRubricId: "news-rubric", agents, improve: { agents: ["writer"] } });
    const arm = (id: string) => ({ id: `${id}-arm`, factoryId: id, slug: "a", status: "active" as const, configJson: "{}" });
    await run(registerVerticalPlugin(test.db, { id: "more", name: "M", version: "1", rubrics: [], factories: [other, { ...other, id: "third" }], arms: [arm("other"), arm("third")] }));
    for (const id of ["other", "third"]) {
      test.db.raw
        .prepare(`INSERT INTO factory_runs (id, factory_id, queue_id, arm_id, title, status, rubric_score, input_sha256, manifest_json, created_at, updated_at) VALUES (?, ?, 'default', ?, 't', 'failed', 10, 's', '{}', '2026', '2026')`)
        .run(`${id}-run`, id, `${id}-arm`);
    }
    const askFor = (factoryId: string, at: string) =>
      run(requestProposal(test.deps, { factoryId, actor: "operator", now: day(at) }).pipe(Effect.match({ onSuccess: () => "asked", onFailure: ({ message }) => message })));
    // Two places a day, one taken: the other goes to whoever comes first.
    const rest = await Promise.all([askFor("other", "2026-03-01T23:59:00Z"), askFor("third", "2026-03-01T23:59:00Z")]);
    expect(rest.filter((said) => said === "asked")).toHaveLength(1);
    expect(rest.filter((said) => said.includes("max_per_day"))).toHaveLength(1);
    expect(await askFor("third", "2026-03-02T00:00:00Z")).toBe("asked");
  });

  it("asks by itself after enough runs, not while one is under way or candidates wait for a decision", async () => {
    const test = await news({ enabled: true, everyRuns: 2, maxPerDay: 9, maxOpenCandidates: 1 });
    const later = (seconds: number) => new Date(Date.now() + seconds * 1_000);
    await test.article("r1", 40);
    await test.sweep(later(0));
    expect(test.proposals()).toBe(0);
    await test.article("r2", 40);
    await test.sweep(later(0));
    await test.sweep(later(0));
    expect(test.proposals()).toBe(1);
    const runId = String(test.db.raw.prepare(`SELECT id FROM factory_runs WHERE factory_id = ?`).get(PROPOSAL_FACTORY_ID)?.["id"]);
    await test.answer(runId);
    await test.article("r3", 40);
    await test.article("r4", 40);
    await test.sweep(later(1));
    // The candidate is there, and nobody has decided on it.
    expect(test.arms()).toHaveLength(2);
    expect(test.proposals()).toBe(1);
    await run(setBanditArmStatus.run(test.deps, { armId: `arm_${runId}`, status: "retired" }));
    await test.sweep(later(2));
    expect(test.proposals()).toBe(2);
  });

  it("looks again only after as many new runs when there was nothing to learn from", async () => {
    const test = await news({ enabled: true, everyRuns: 2 });
    await test.article("r1", 95);
    await test.article("r2", 95);
    for (let i = 0; i < 3; i += 1) await test.sweep(new Date());
    const skipped = test.events("gepa_proposal_skipped");
    expect(skipped).toMatchObject([{ factory_id: "news" }]);
    expect(skipped[0]?.["payload_json"]).toContain("nothing to learn from");
    expect(test.proposals()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await test.article("r3", 40);
    await test.sweep(new Date());
    expect(test.proposals()).toBe(0);
    await test.article("r4", 95);
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);
  });
});

describe("from an accepted proposal to its arm", () => {
  // @spec INV-GEPA-002, INV-GEPA-003
  it("adds one candidate with the parent's settings and the new instructions, and touches no other arm", async () => {
    const test = await news();
    await test.article("bad", 40);
    const [base] = test.arms();
    const { runId } = await test.asked();
    await test.answer(runId);
    expect(await test.refused()).toContain("under way already");
    await Promise.all([test.sweep(), test.sweep()]);
    await test.sweep();

    const [before, made, ...more] = test.arms();
    expect(before).toEqual(base);
    expect(more).toEqual([]);
    expect(made).toMatchObject({ id: `arm_${runId}`, slug: `base-gepa-${runId.slice(-6)}`, status: "candidate", parent_arm_id: "base", optimizer: "gepa", trials: 0 });
    const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
    expect(json(made?.["config_json"])).toMatchObject({
      tone: "dry",
      role: "gepa",
      createdBy: "gepa",
      agents: { critic: { reasoning: "low" }, writer: { instructions: "Write in Markdown. Lead with the point." } },
    });
    expect(json(made?.["proposal_json"])).toEqual({ runId, agent: "writer", diagnosis: "The point comes late", before: "Write in Markdown." });
    expect(test.events("gepa_candidate_created")).toMatchObject([{ run_id: runId, factory_id: "news" }]);
    const listed = (await run(listBandits.run(test.deps, { factoryId: "news" }))).arms.find(({ id }) => id === `arm_${runId}`);
    expect(listed?.proposal).toMatchObject({ diagnosis: "The point comes late", before: "Write in Markdown.", after: "Write in Markdown. Lead with the point." });

    // No new run uses it until somebody makes it active.
    await run(test.push("next", "news"));
    expect(test.db.raw.prepare(`SELECT arm_id FROM factory_runs WHERE id = 'next'`).get()).toMatchObject({ arm_id: "base" });
    await run(setBanditArmStatus.run(test.deps, { armId: "base", status: "retired" }));
    await run(setBanditArmStatus.run(test.deps, { armId: `arm_${runId}`, status: "active" }));
    await run(test.push("after", "news"));
    expect(test.db.raw.prepare(`SELECT arm_id FROM factory_runs WHERE id = 'after'`).get()).toMatchObject({ arm_id: `arm_${runId}` });
  });

  // @spec INV-GEPA-003
  it("refuses once, and for good, an answer whose arm could not be used", async () => {
    const lost = async (lose: (test: Awaited<ReturnType<typeof news>>) => Promise<void> | void) => {
      const test = await news();
      await test.article("bad", 40);
      const { runId } = await test.asked();
      await test.answer(runId);
      await lose(test);
      await test.sweep();
      await test.sweep();
      expect(test.arms().filter((arm) => arm["optimizer"] === "gepa")).toEqual([]);
      const refusals = test.events("gepa_candidate_refused");
      expect(refusals).toHaveLength(1);
      return String(refusals[0]?.["payload_json"]);
    };
    expect(await lost((test) => test.db.raw.exec(`DELETE FROM bandit_arms`))).toContain("parent arm");
    expect(await lost((test) => test.db.raw.exec(`DELETE FROM factories WHERE id = 'news'`))).toContain("is gone");
    expect(await lost((test) => test.db.raw.exec(`UPDATE factories SET improve_json = NULL WHERE id = 'news'`))).toContain("no longer asks");
    expect(await lost((test) => test.load({ agents: [{ name: "writer" }] }).then(() => undefined))).toContain("critic");
  });

  it("adds nothing for a proposal that failed its check, and another may then be asked for", async () => {
    const test = await news();
    await test.article("bad", 40);
    const { runId } = await test.asked();
    await run(test.register("gepa", { workflows: ["factorify-gepa@1"] }));
    const attempt = await run(test.take(runId, "gepa"));
    await run(attempt.finish(failed("proposal_refused")));
    await test.sweep();
    expect(test.arms()).toHaveLength(1);
    expect(await test.refused()).toMatch(/^asked/);
  });
});

describe("the bandit list and the operator's request", () => {
  it("shows the arms no other active arm beats, and answers a request with its run", async () => {
    const test = await news();
    await test.article("bad", 40);
    const { arms, gepa } = await run(listBandits.run(test.deps, { factoryId: "news" }));
    expect(arms).toMatchObject([{ id: "base", onFrontier: true, proposal_json: null }]);
    expect(gepa).toEqual({ enabled: true, howToEnable: null, factories: [{ factoryId: "news", agents: ["writer"] }] });
    const made = await run(triggerGepa.run(test.deps, { factoryId: "news" }));
    expect(made).toMatchObject({ ok: true, agent: "writer" });
    expect(made.runId).toMatch(/^run_gepa_/);
  });

  it("improves the best arm on the frontier, or the one that is asked for", async () => {
    const test = await news();
    const add = test.db.raw.prepare(`INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, trials, successes, reward_sum, updated_at) VALUES (?, 'news', ?, ?, '{}', 10, ?, ?, 'then')`);
    add.run("best", "best", "active", 9, 9);
    add.run("poor", "poor", "active", 2, 2);
    add.run("old", "old", "retired", 10, 10);
    for (const arm of ["best", "poor"]) {
      await run(test.deps.queueAndon.pushBatch("default", { factoryId: "news", armId: arm, items: [{ runId: `run-${arm}`, title: arm, payloadJson: "{}" }] }));
      const attempt = await run(test.take(`run-${arm}`));
      await run(attempt.judge("check", 10));
      await run(attempt.finish());
    }
    const first = await test.asked();
    expect(first.parentArmId).toBe("best");
    await run(cancelRun.run(test.deps, { runId: first.runId }));
    expect((await test.asked({ parentArmId: "poor" })).parentArmId).toBe("poor");
  });
});
