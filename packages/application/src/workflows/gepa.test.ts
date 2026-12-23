/** Proposals on a real control plane: what they learn from, what limits them, and the arm they end as. */
import { defaultFactorifyConfig, mergeFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { pruneClosedRunHistory } from "@domains/factory-runs";
import { failureCode } from "@domains/factory-runs/testing";
import { ACCEPTED_STEP, promptChars, PROPOSAL_FACTORY_ID, ProposalInput, reflectionPrompt } from "@factorify/optimizer";
import { Effect, Result, Schema } from "effect";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run, tempDir } from "@factorify/testing/testing";
import { runMigrations } from "../platform/db/migrations";
import { requestProposal, sweepProposals } from "./gepa";
import { registerVerticalPlugin } from "./plugins";
import { proposeUniqueTopics } from "./propose-topics";
import { factory, failed, ok, openWorkflowTest } from "./run-workflow/testing";
import type { VerticalFactorySpec } from "@factorify/sdk/factory-settings";
import { listBandits, setBanditArmStatus, triggerGepa } from "../features/bandits/use-cases";
import { createAnnotation } from "../features/annotations/use-cases";
import { resolveApproval } from "../features/approvals/use-cases";
import { listFactories } from "../features/factories/use-cases";
import { recordRunMetric } from "../features/run-telemetry/use-cases";
import type { ControlPlaneDeps } from "../platform/use-case";
import { cancelRun } from "../features/runs/run-control";
import { getRun, resumeRun, spawnChildRun } from "../features/runs/use-cases";

const NOW = new Date();

const agents = [{ name: "writer", instructions: "Write in Markdown." }, { name: "critic" }];

/** The factory `news`, whose writer may be improved, with one active arm. */
const news = async (gepa: Partial<FactorifyConfig["gepa"]> = { enabled: true }, over: Partial<VerticalFactorySpec> = {}, dbPath?: string) => {
  const test = await run(openWorkflowTest(mergeFactorifyConfig({ gepa, alerts: { andonConsecutiveFailures: 100 } }), dbPath));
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
  const article = async (runId: string, score: number, more: { readonly evidence?: string; readonly text?: string; readonly error?: string; readonly blockers?: number; readonly factoryId?: string } = {}) => {
    await run(test.push(runId, more.factoryId ?? "news"));
    const attempt = await run(test.take(runId));
    await run(attempt.startStep("draft"));
    await run(
      attempt.finishStep("draft", ok({ value: more.text ?? `Text of ${runId}`, thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), {
        agents: [{ agent: "writer", instanceId: "claude" }],
      }),
    );
    if (more.error !== undefined) {
      await run(attempt.startStep("shoot"));
      await run(attempt.finishStep("shoot", failed(more.error)));
      await run(attempt.finish(failed(more.error)));
      return;
    }
    const { blockers = 0 } = more;
    const passed = score >= 80 && blockers === 0;
    const criteria = [
      { id: "clear", score, passed, evidence: more.evidence ?? `Evidence of ${runId}` },
      { id: "short", score: 100, passed: true, evidence: "It is short" },
    ];
    await run(attempt.startStep("check", "eval"));
    await run(attempt.finishStep("check", ok({ score, blockers, note: "A note", passed, criteria }), { kind: "eval", score, blockers }));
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
  /** How many factories and queues GEPA has made for itself. */
  const own = () => test.db.raw.prepare(`SELECT (SELECT COUNT(*) FROM factories WHERE id = ?1) AS factories, (SELECT COUNT(*) FROM queues WHERE id = ?1) AS queues`).get(PROPOSAL_FACTORY_ID);
  const events = (type: string) => test.db.raw.prepare(`SELECT run_id, factory_id, payload_json FROM factory_events WHERE event_type = ? ORDER BY rowid`).all(type);
  return { ...test, load, article, ask, asked, refused, inputOf, answer, sweep, arms, proposals, own, events };
};

/** A control plane that is held up once it has read all it needs, just before it writes, until `meanwhile` is over on another one. */
const heldUp = (deps: ControlPlaneDeps, meanwhile: () => Promise<void>): ControlPlaneDeps => {
  let isHeld = true;
  const untilThen = Effect.suspend(() => {
    if (!isHeld) return Effect.void;
    isHeld = false;
    return Effect.promise(meanwhile);
  });
  return {
    ...deps,
    rubrics: { ...deps.rubrics, list: () => Effect.tap(deps.rubrics.list(), () => untilThen) },
    arms: { ...deps.arms, list: (factoryId) => Effect.tap(deps.arms.list(factoryId), () => untilThen) },
  };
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
  it("makes no arm of a proposal that has ended while it is off, and makes it once it is on again", async () => {
    const path = join(tempDir(), "control-plane.db");
    const on = await news({ enabled: true }, {}, path);
    await on.article("bad", 40);
    const { runId } = await on.asked();
    await on.answer(runId);
    const off = await news(defaultFactorifyConfig.gepa, {}, path);
    const told = () => [...on.events("gepa_candidate_created"), ...on.events("gepa_candidate_refused"), ...on.events("gepa_proposal_skipped")];
    await off.sweep();
    expect([off.arms().length, told()]).toEqual([1, []]);
    expect(await failureCode(off.push("by_hand", PROPOSAL_FACTORY_ID))).toBe("bad_request");
    await on.sweep();
    expect([on.arms().length, told()]).toMatchObject([2, [{ run_id: runId }]]);
    expect(on.proposals()).toBe(1);
  });

  // @spec INV-GEPA-001
  it("refuses a factory that did not opt in, and an agent it did not name, says what to add, and leaves nothing behind", async () => {
    const test = await news({ enabled: true }, {});
    await test.article("r1", 40);
    expect(await test.refused({ agent: "critic" })).toMatch(/improve\.agents of "news" does not list "critic"\. It lists: writer/);
    expect(await test.refused({ parentArmId: "nobody" })).toMatch(/no arm "nobody"/);
    expect(await run(requestProposal(test.deps, { factoryId: "fac", actor: "operator", now: NOW }).pipe(Effect.flip, Effect.map(({ message }) => message)))).toMatch(/Add improve: \{ agents/);
    // Its own factory has no `improve`, so it never works on itself.
    expect(await run(requestProposal(test.deps, { factoryId: PROPOSAL_FACTORY_ID, actor: "operator", now: NOW }).pipe(Effect.flip, Effect.map(({ message }) => message)))).toMatch(/There is no factory|has not opted in/);
    expect(test.proposals()).toBe(0);
    expect(test.own()).toEqual({ factories: 0, queues: 0 });
  });

  it("refuses a proposer that cannot answer before anything is spent", async () => {
    const nobody = await news({ enabled: true, provider: "nobody" });
    expect(await nobody.refused()).toMatch(/"nobody" is not one of the providers/);
    const level = await news({ enabled: true, reasoning: "extreme" });
    expect(await level.refused()).toMatch(/\[gepa\] in config\.toml cannot be used/);
    const off = await news();
    await off.article("bad", 40);
    await run(off.deps.providerCredentials.updateProvider("claude", { enabled: false }));
    expect(await off.refused()).toMatch(/"claude" is turned off/);
    expect(off.proposals()).toBe(0);
  });

  it("says so when no online worker can carry it out, in the answer, in the list and to whoever asks next", async () => {
    const test = await news();
    await test.article("bad", 40);
    await run(test.register("other", { workflows: ["factorify-gepa@1"], capabilities: ["agent:codex"] }));
    const { runId, notice } = await test.asked();
    expect(notice).toMatch(/No online worker can ask "claude"/);
    expect(await test.refused()).toMatch(/under way already: run run_gepa_\w+\. No online worker can ask "claude"/);
    const shown = async () => (await run(listBandits.run(test.deps, { factoryId: "news" }))).gepa.factories[0]?.proposal;
    expect(await shown()).toMatchObject({ runId, status: "queued", notice });
    await run(test.register("able", { workflows: ["factorify-gepa@1"], capabilities: ["agent:claude"] }));
    expect(await shown()).toMatchObject({ runId, status: "queued", notice: null });
  });

  it("freezes in its input what the arm says now, what must stay, and who proposes", async () => {
    const test = await news({ enabled: true, model: "opus", reasoning: "high" });
    await test.article("bad", 40, { evidence: "The point is in the last line", text: "Long story" });
    await test.article("good", 95, { text: "Short and clear" });
    await run(test.register("able", { workflows: ["factorify-gepa@1"], capabilities: ["agent:claude"] }));
    const { runId, ...made } = await test.asked();
    expect(made).toEqual({ factoryId: "news", parentArmId: "base", agent: "writer", learntFromRuns: 1, notice: null });
    const { payload, runConfigSha256 } = test.inputOf(runId);
    expect(payload).toEqual({
      targetFactoryId: "news",
      parentArmId: "base",
      agent: "writer",
      instructions: "Write in Markdown.",
      keep: ["Clear to read", "Name every source"],
      traces: [{ runId: "bad", title: "bad", problem: "below the pass mark", score: 40, findings: ["clear (40): The point is in the last line"], notes: [], output: "Long story" }],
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
  it("learns from work that a judge or a person turned down", async () => {
    const test = await news({ enabled: true, maxTraces: 20 });
    await test.article("judged", 40);
    await test.article("blocked", 90, { blockers: 1 });
    await test.article("marked", 90);
    await run(createAnnotation.run(test.deps, { runId: "marked", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Wrong tone", tags: ["tone"] }));
    await test.article("overruled", 50);
    await run(createAnnotation.run(test.deps, { runId: "overruled", factoryId: "news", verdict: "good", reviewer: "sam" }));
    await test.article("fine", 90);
    const { payload } = test.inputOf((await test.asked()).runId);
    const problems = Object.fromEntries(payload.traces.map((trace) => [trace.runId, trace.problem]));
    expect(problems).toEqual({ judged: "below the pass mark", blocked: "stopped by a hard blocker", marked: "marked bad by a person" });
    expect(payload.traces.find(({ runId }) => runId === "marked")?.notes).toEqual(["Wrong tone #tone"]);
    expect(payload.goodExamples.map(({ runId }) => runId)).toEqual(["fine"]);
  });

  // @spec INV-GEPA-010
  it("does not learn from a run for which nobody judged the work, whatever it failed with", async () => {
    const test = await news();
    const errors = ["defect", "provider_rate_limit_claude", "command_exit_1", "answer_does_not_fit", "rubric_unreadable", "elevenlabs_http_401", "media_refused", "no_verdict", "failed", "TimeoutError", "UnknownError", "shop_unreachable", "too_many_words"];
    for (const error of errors) await test.article(`run-${error}`, 0, { error });
    expect(await test.refused()).toMatch(/nothing to learn from/);
  });

  it("finds a lesson behind many newer runs that are none", async () => {
    const test = await news({ enabled: true, maxTraces: 1 });
    await test.article("bad", 40);
    // Turned down, but with nothing left to read: their history is pruned.
    for (let i = 0; i < 30; i += 1) {
      await run(test.push(`bare-${i}`, "news"));
      const attempt = await run(test.take(`bare-${i}`));
      await run(attempt.judge("check", 10));
      await run(attempt.finish());
    }
    expect(test.inputOf((await test.asked()).runId).payload.traces.map(({ runId }) => runId)).toEqual(["bad"]);
  });

  // @spec INV-GEPA-010
  it("learns nothing from a run whose history was pruned, unless a person said what was wrong", async () => {
    const test = await news();
    await test.article("bad", 40);
    const prune = () => run(pruneClosedRunHistory(test.db.orm, { now: new Date(Date.now() + 100 * 86_400_000), retainDays: 30, batchSize: 50 }));
    await prune();
    expect(await test.refused()).toMatch(/nothing to learn from/);
    await run(createAnnotation.run(test.deps, { runId: "bad", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Too long" }));
    expect(test.inputOf((await test.asked()).runId).payload.traces).toEqual([
      { runId: "bad", title: "bad", problem: "marked bad by a person", score: 40, findings: [], notes: ["Too long"] },
    ]);
  });

  it("gives with a draft what was found in that draft, not in an earlier one", async () => {
    const test = await news();
    const drafts = async (runId: string, scores: ReadonlyArray<number | undefined>) => {
      await run(test.push(runId, "news"));
      const attempt = await run(test.take(runId));
      for (const [n, score] of scores.entries()) {
        await run(attempt.startStep(`draft-${n}`));
        await run(attempt.finishStep(`draft-${n}`, ok({ value: `Draft ${n}`, thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), { agents: [{ agent: "writer", instanceId: "claude" }] }));
        if (score === undefined) return run(attempt.finish(failed("provider_down")));
        const criteria = [{ id: "clear", score, passed: score >= 80, evidence: `About draft ${n}` }];
        await run(attempt.startStep(`check-${n}`, "eval"));
        await run(attempt.finishStep(`check-${n}`, ok({ score, blockers: 0, note: `Note ${n}`, passed: score >= 80, criteria }), { kind: "eval", score, blockers: 0 }));
      }
      return run(attempt.finish());
    };
    await drafts("marked", [40, 95]);
    await run(createAnnotation.run(test.deps, { runId: "marked", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Off topic" }));
    // Nobody judged the second draft, so nothing is known against it.
    await drafts("crashed", [40, undefined]);
    const { payload } = test.inputOf((await test.asked()).runId);
    expect(payload.traces).toEqual([
      { runId: "marked", title: "marked", problem: "marked bad by a person", score: 95, findings: ["Note 1"], notes: ["Off topic"], output: "Draft 1" },
    ]);
  });

  it("shows the version a reviewer sent back, with the reviewer's note", async () => {
    const test = await news();
    await run(test.push("r1", "news"));
    const by = { agents: [{ agent: "writer", instanceId: "claude" }] };
    const first = await run(test.take("r1"));
    await run(first.startStep("draft"));
    await run(first.finishStep("draft", ok({ value: "First", thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), by));
    await test.load({ approvalMode: "needs_human_approve" });
    await run(first.ask({ kind: "review", name: "approve", rewindTo: "draft" }));
    await run(first.waitFor("approve"));
    await run(resolveApproval.run(test.deps, { approvalId: await run(test.gate("r1", "approve")), decision: "rewind", reviewer: "sam", note: "Say who said so" }));
    const second = await run(test.take("r1"));
    await run(second.startStep("draft"));
    await run(second.finishStep("draft", ok({ value: "Second", thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), by));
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

  it("takes no more runs than it may", async () => {
    const test = await news({ enabled: true, maxTraces: 3 });
    for (const runId of ["r1", "r2", "r3", "r4"]) await test.article(runId, 10);
    expect(test.inputOf((await test.asked()).runId).payload.traces).toHaveLength(3);
  });

  // @spec INV-GEPA-008
  it.each([
    ["plain text", "x"],
    ["text that is escaped", "<"],
    ["control characters", "\u0001"],
    ["characters of two halves", "a\u{1F600}\u{1F600}"],
  ])("sends no more than it may of %s, everywhere it can stand", async (_name, unit) => {
    const test = await news({ enabled: true, maxTraces: 50 });
    const long = unit.repeat(5_000);
    for (let i = 0; i < 12; i += 1) {
      await test.article(`r${i}`, 10, { evidence: long, text: long });
      for (let n = 0; n < 3; n += 1) await run(createAnnotation.run(test.deps, { runId: `r${i}`, factoryId: "news", verdict: "bad", reviewer: "sam", note: long }));
    }
    for (let i = 0; i < 3; i += 1) await test.article(`g${i}`, 95, { text: long });
    const { payload } = test.inputOf((await test.asked()).runId);
    expect(payload.traces.length).toBeGreaterThan(3);
    expect(payload.goodExamples.length).toBeGreaterThan(0);
    for (const trace of payload.traces) expect(promptChars(trace)).toBeLessThanOrEqual(5_000);
    expect(promptChars(payload.traces) + promptChars(payload.goodExamples)).toBeLessThanOrEqual(30_000);
    const bare = reflectionPrompt({ ...payload, traces: [], goodExamples: [] }).length;
    expect(reflectionPrompt(payload).length - bare).toBeLessThanOrEqual(30_200);
    expect(JSON.stringify(payload)).not.toMatch(/\\ud83d(?!\\ude00)/);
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
    for (const factoryId of ["other", "third"]) await test.article(`${factoryId}-run`, 10, { factoryId });
    const askFor = (factoryId: string, at: string) =>
      run(requestProposal(test.deps, { factoryId, actor: "operator", now: day(at) }).pipe(Effect.match({ onSuccess: () => "asked", onFailure: ({ message }) => message })));
    // Two places a day, one taken: the other goes to whoever comes first.
    const rest = await Promise.all([askFor("other", "2026-03-01T23:59:00Z"), askFor("third", "2026-03-01T23:59:00Z")]);
    expect(rest.filter((said) => said === "asked")).toHaveLength(1);
    expect(rest.filter((said) => said.includes("max_per_day"))).toHaveLength(1);
    expect(await askFor("third", "2026-03-02T00:00:00Z")).toBe("asked");
  });

  // @spec INV-GEPA-004
  it("makes one when two control planes on one database are asked at once", async () => {
    const path = join(tempDir(), "control-plane.db");
    const a = await news({ enabled: true }, {}, path);
    const b = await news({ enabled: true }, {}, path);
    await a.article("bad", 40);
    const said = await Promise.all([a, b, a, b].map((test) => test.refused()));
    expect(said.filter((one) => one.startsWith("asked"))).toHaveLength(1);
    expect(a.proposals()).toBe(1);
  });

  // @spec INV-GEPA-004
  it("checks its limits in the transaction that makes the run, so that another control plane cannot come between", async () => {
    const other = factory("other", { defaultRubricId: "news-rubric", agents, improve: { agents: ["writer"] } });
    const late = async (factoryId: string) => {
      const path = join(tempDir(), "control-plane.db");
      const a = await news({ enabled: true, maxPerDay: 1 }, {}, path);
      const b = await news({ enabled: true, maxPerDay: factoryId === "news" ? 9 : 1 }, {}, path);
      await run(registerVerticalPlugin(a.db, { id: "more", name: "M", version: "1", rubrics: [], factories: [other], arms: [{ id: "other-arm", factoryId: "other", slug: "a", status: "active", configJson: "{}" }] }));
      for (const id of ["news", "other"]) await a.article(`${id}-bad`, 40, { factoryId: id });
      const byB: Array<string> = [];
      const deps = heldUp(a.deps, async () => void byB.push((await b.asked()).factoryId));
      const { message } = await run(Effect.flip(requestProposal(deps, { factoryId, actor: "operator", now: NOW })));
      expect([byB, a.proposals()]).toEqual([["news"], 1]);
      return message;
    };
    expect(await late("news")).toContain("under way already");
    expect(await late("other")).toContain("max_per_day");
  });

  // @spec INV-GEPA-004
  it("is the only one that starts proposal runs: a push, a topic, a schedule, a webhook and a child run cannot", async () => {
    const test = await news({ enabled: true, maxPerDay: 1 });
    await test.article("bad", 40);
    await test.answer((await test.asked()).runId);
    await test.sweep();
    const { deps } = test;
    const factoryId = PROPOSAL_FACTORY_ID;
    await run(test.push("parent", "news"));
    await run(deps.schedules.createSchedule({ id: "sch", name: "Nightly", factoryId, cronExpr: "0 0 * * *" }));
    const refusals = await Promise.all([
      failureCode(test.push("by_hand", factoryId)),
      failureCode(proposeUniqueTopics(deps.db.orm, "default", { factoryId, topics: [{ title: "t", payloadJson: "{}" }] })),
      failureCode(deps.webhooks.createTrigger({ name: "Hook", factoryId })),
      failureCode(spawnChildRun.run(deps, { parentRunId: "parent", parentStageId: "draft", factoryId, title: "Child", payloadJson: "{}" })),
      failureCode(deps.schedules.triggerScheduleNow("sch")),
    ]);
    expect(refusals).toEqual(Array(5).fill("bad_request"));
    test.db.raw.exec(`UPDATE workflow_schedules SET next_run_at = '2026-01-01T00:00:00.000Z'`);
    const [tick] = await run(deps.schedules.tickDueSchedules(new Date("2026-01-01T00:00:01.000Z"), 60));
    expect(tick).toMatchObject({ outcome: "skipped", createdRunIds: [] });
    expect((await run(deps.schedules.getSchedule("sch")))?.last_error).toContain("asking for a proposal");
    expect(test.proposals()).toBe(1);
  });

  // @spec INV-GEPA-004
  it("never resumes a proposal, whatever became of it, so none is paid for twice", async () => {
    const test = await news({ enabled: true, maxPerDay: 9 });
    await test.article("bad", 40);
    const resumed = (runId: string, fromStage?: string) =>
      run(resumeRun.run(test.deps, { runId, ...(fromStage ? { fromStage } : {}) }).pipe(Effect.match({ onSuccess: () => "resumed", onFailure: ({ code, message }) => `${code}: ${message}` })));
    const refusal = /^conflict: .*GEPA proposal, which is never resumed.*Ask for a new one$/;
    const { runId } = await test.asked();
    await test.answer(runId);
    expect(await resumed(runId, ACCEPTED_STEP)).toMatch(refusal);
    await test.sweep();
    expect(await resumed(runId, ACCEPTED_STEP)).toMatch(refusal);
    const next = await test.asked();
    await run(cancelRun.run(test.deps, { runId: next.runId }));
    expect(await resumed(next.runId)).toMatch(refusal);
    expect([test.runRow(runId).status, test.runRow(next.runId).status]).toEqual(["passed", "cancelled"]);
    expect(test.arms()).toHaveLength(2);
  });

  // @spec INV-GEPA-009
  it("does not ask by itself about the same runs again, whatever became of the last proposal", async () => {
    const test = await news({ enabled: true, everyRuns: 2, maxPerDay: 100 });
    const pause = () => new Promise((resolve) => setTimeout(resolve, 3));
    const twoGood = async (n: number) => {
      await pause();
      await test.article(`g${n}a`, 95);
      await test.article(`g${n}b`, 95);
      await pause();
      await test.sweep(new Date());
    };
    await test.article("bad", 40);
    await twoGood(0);
    const last = () => String(test.db.raw.prepare(`SELECT id FROM factory_runs WHERE factory_id = ? ORDER BY rowid DESC`).get(PROPOSAL_FACTORY_ID)?.["id"]);
    await run(cancelRun.run(test.deps, { runId: last() }));
    for (const n of [1, 2, 3]) await twoGood(n);
    expect(test.proposals()).toBe(1);
    const skipped = test.events("gepa_proposal_skipped");
    expect(skipped).toHaveLength(3);
    expect(skipped[0]?.["payload_json"]).toContain("nothing new to learn from");
    // A person may ask all the same.
    await run(cancelRun.run(test.deps, { runId: (await test.asked({}, new Date())).runId }));
    // What a person says now about an old run is new.
    await pause();
    await run(createAnnotation.run(test.deps, { runId: "g1a", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Dull" }));
    await twoGood(4);
    expect(test.proposals()).toBe(3);
  });

  it("does not count a run again because it was annotated", async () => {
    const test = await news({ enabled: true, everyRuns: 2 });
    for (const runId of ["a", "b"]) await test.article(runId, 95);
    await test.sweep(new Date());
    await new Promise((resolve) => setTimeout(resolve, 3));
    for (const runId of ["a", "b"]) await run(createAnnotation.run(test.deps, { runId, factoryId: "news", verdict: "bad", reviewer: "sam" }));
    await test.sweep(new Date());
    expect(test.proposals()).toBe(0);
    expect(test.events("gepa_proposal_skipped")).toHaveLength(1);
  });

  it("writes nothing while its limits hold it back", async () => {
    const test = await news({ enabled: true, everyRuns: 1, maxPerDay: 0 });
    await test.article("bad", 40);
    await test.sweep(new Date());
    expect(test.own()).toEqual({ factories: 0, queues: 0 });
    expect(test.events("gepa_proposal_skipped")).toEqual([]);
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

    // Until somebody makes it active, only a run that names it is given it.
    await run(test.push("next", "news"));
    expect(test.db.raw.prepare(`SELECT arm_id FROM factory_runs WHERE id = 'next'`).get()).toMatchObject({ arm_id: "base" });
    await run(test.deps.queueAndon.pushBatch("default", { factoryId: "news", armId: `arm_${runId}`, items: [{ runId: "tried", title: "tried", payloadJson: "{}" }] }));
    const tried = test.db.raw.prepare(`SELECT arm_id, manifest_json FROM factory_runs WHERE id = 'tried'`).get();
    expect(tried).toMatchObject({ arm_id: `arm_${runId}` });
    expect(json(tried?.["manifest_json"])).toMatchObject({ config: { agents: { writer: { instructions: "Write in Markdown. Lead with the point." } } } });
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

  // @spec INV-GEPA-003
  it("refuses it once when two control planes look at it at the same time", async () => {
    const path = join(tempDir(), "control-plane.db");
    const a = await news({ enabled: true }, {}, path);
    const b = await news({ enabled: true }, {}, path);
    await a.article("bad", 40);
    await a.answer((await a.asked()).runId);
    a.db.raw.exec(`DELETE FROM bandit_arms`);
    await run(sweepProposals(heldUp(a.deps, () => b.sweep()), NOW));
    expect(a.events("gepa_candidate_refused")).toHaveLength(1);
    expect(a.arms()).toEqual([]);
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
    expect(gepa).toEqual({ enabled: true, howToEnable: null, factories: [{ factoryId: "news", agents: ["writer"], proposal: null }] });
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
      await run(attempt.startStep("check", "eval"));
      await run(attempt.finishStep("check", ok({ score: 10, note: "Dull" }), { kind: "eval", score: 10, blockers: 0 }));
      await run(attempt.finish());
    }
    const first = await test.asked();
    expect(first.parentArmId).toBe("best");
    await run(cancelRun.run(test.deps, { runId: first.runId }));
    expect((await test.asked({ parentArmId: "poor" })).parentArmId).toBe("poor");
  });
});

describe("proposals among everything else", () => {
  // @spec INV-GEPA-005
  it("shows its runs among the runs, and its factory, rubric and runs nowhere people work with their own", async () => {
    const test = await news();
    await test.article("bad", 40);
    await run(createAnnotation.run(test.deps, { runId: "bad", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Dull" }));
    const seen = async () => {
      const { factories, rubrics } = await run(listFactories.run(test.deps, {}));
      const review = await run(test.deps.runList.page({ bucket: "human-approval", limit: 50 }));
      const unjudged = await run(test.deps.runList.page({ bucket: "unjudged", limit: 50 }));
      const toAnnotate = await run(test.deps.runList.page({ unannotatedOnly: true, limit: 50 }));
      return {
        factories: factories.map(({ id }) => id),
        rubrics: rubrics.map(({ id }) => id),
        review: review.runs.map(({ id }) => id),
        unjudged: unjudged.runs.map(({ id }) => id),
        toAnnotate: toAnnotate.runs.map(({ id }) => id),
        analytics: await run(test.deps.runList.analytics()),
      };
    };
    const before = await seen();
    const { runId } = await test.asked();
    await test.answer(runId);
    await test.sweep();
    expect(await seen()).toEqual(before);
    expect((await run(test.deps.runList.page({ limit: 50 }))).runs.map(({ id }) => id)).toContain(runId);
    expect((await run(test.deps.runList.page({ factoryId: PROPOSAL_FACTORY_ID, limit: 50 }))).runs.map(({ id }) => id)).toEqual([runId]);
    expect((await run(getRun.run(test.deps, { runId }))).run.id).toBe(runId);
  });

  it("adds what it needs to a database from before, and leaves its candidates as they are", async () => {
    const test = await news();
    test.db.raw.exec(`ALTER TABLE bandit_arms DROP COLUMN proposal_json;
      INSERT INTO bandit_arms (id, factory_id, slug, status, parent_arm_id, optimizer, config_json, updated_at) VALUES ('old', 'news', 'old', 'candidate', 'base', 'gepa-manual', '{}', 'then')`);
    await run(runMigrations(test.db));
    await test.article("bad", 40);
    await test.answer((await test.asked()).runId);
    await test.sweep();
    const { arms } = await run(listBandits.run(test.deps, { factoryId: "news" }));
    expect(arms).toHaveLength(3);
    expect(arms.find(({ id }) => id === "old")).toMatchObject({ proposal: null, status: "candidate" });
  });
});

describe("learning from measured reward", () => {
  const rewardFormula = {
    scoreWeight: 0,
    metrics: [{ metric: "stayed_pct", weight: 1, fullMarkAt: 100 }],
  };
  const rewardFactory = (over: Partial<VerticalFactorySpec> = {}) =>
    news(
      { enabled: true, maxPerDay: 20, maxTraces: 10 },
      {
        reward: rewardFormula,
        improve: { agents: ["writer"], keep: ["Name every source"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
        ...over,
      },
    );
  const measure = (
    test: Awaited<ReturnType<typeof news>>,
    runId: string,
    metricKey: string,
    value: number,
    more: { readonly unit?: "count" | "ratio" | "percent" | "seconds" | "currency" | "score"; readonly observedAt?: string; readonly lagHours?: number } = {},
  ) =>
    run(
      recordRunMetric.run(test.deps, {
        runId,
        metricKey,
        value,
        unit: more.unit ?? "percent",
        source: "api",
        ...(more.observedAt !== undefined ? { observedAt: more.observedAt } : {}),
        ...(more.lagHours !== undefined ? { lagHours: more.lagHours } : {}),
      }),
    );

  it("refuses learnFrom at registration when the factory reward has no metrics", async () => {
    const test = await news();
    const res = await run(
      Effect.result(
        registerVerticalPlugin(test.db, {
          id: "no-metrics",
          name: "No metrics",
          version: "1",
          rubrics: [],
          arms: [],
          factories: [
            factory("score-only", {
              defaultRubricId: "news-rubric",
              agents,
              reward: { scoreWeight: 1, metrics: [] },
              improve: { agents: ["writer"], learnFrom: { by: "reward" } },
            }),
          ],
        }),
      ),
    );
    expect(Result.isFailure(res)).toBe(true);
    if (Result.isFailure(res)) expect(res.failure.message).toMatch(/reward has no metrics/i);
  });

  // @spec INV-GEPA-010
  it("turns a high judge score with poor metrics into a lesson, keeps findings and notes, and adds cohort median feedback", async () => {
    const test = await rewardFactory();
    await test.article("r1", 98, { text: "Polished but dull", evidence: "Great prose" });
    await run(createAnnotation.run(test.deps, { runId: "r1", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Slow opening" }));
    await test.article("r2", 85, { text: "Average A" });
    await test.article("r3", 85, { text: "Average B" });
    await test.article("r4", 82, { text: "Punchy opening" });

    // Cohort stayed_pct: [41, 56, 60, 82] -> median 58.
    await measure(test, "r1", "stayed_pct", 41);
    await measure(test, "r2", "stayed_pct", 56);
    await measure(test, "r3", "stayed_pct", 60);
    await measure(test, "r4", "stayed_pct", 82);

    const { runId } = await test.asked();
    const { payload } = test.inputOf(runId);
    expect(payload.learnFrom).toBe("reward");
    expect(payload.traces.map(({ runId: id }) => id)).toEqual(["r1"]);
    expect(payload.goodExamples.map(({ runId: id }) => id)).toEqual(["r4"]);
    expect(payload.traces[0]).toMatchObject({
      runId: "r1",
      score: 98,
      notes: ["Slow opening"],
      output: "Polished but dull",
    });
    expect(payload.traces[0]?.findings).toEqual(["A note"]);
    expect(payload.traces[0]?.problem).toContain("stayed_pct 41 (median 58)");
    expect(payload.goodExamples[0]?.feedback).toContain("stayed_pct 82 (median 58)");

    // Proposal still only becomes a candidate arm.
    await test.answer(runId);
    await test.sweep();
    expect(test.arms().find((arm) => arm["id"] === `arm_${runId}`)).toMatchObject({ status: "candidate", optimizer: "gepa" });
  });

  // @spec INV-GEPA-011
  it("excludes runs missing any metric or outside afterHours, and includes measurements whose lagHours fall in window", async () => {
    const test = await rewardFactory({
      reward: {
        scoreWeight: 0,
        metrics: [
          { metric: "stayed_pct", weight: 1, fullMarkAt: 100, afterHours: { from: 24, to: 48 } },
          { metric: "ctr", weight: 1, fullMarkAt: 10 },
        ],
      },
    });
    for (const id of ["r1", "r2", "r3", "r4", "missing-ctr", "out-of-window"]) await test.article(id, 90);
    // Missing second metric: excluded.
    await measure(test, "missing-ctr", "stayed_pct", 5, { lagHours: 30 });
    // Outside afterHours (lagHours 10 < 24): excluded.
    await measure(test, "out-of-window", "stayed_pct", 1, { lagHours: 10 });
    await measure(test, "out-of-window", "ctr", 0.1);
    // Four fully measured runs with lagHours inside [24, 48].
    for (const [id, stayed, ctr] of [["r1", 20, 1], ["r2", 40, 4], ["r3", 60, 6], ["r4", 90, 9]] as const) {
      await measure(test, id, "stayed_pct", stayed, { lagHours: 36 });
      await measure(test, id, "ctr", ctr);
    }

    const { payload } = test.inputOf((await test.asked()).runId);
    expect(payload.traces.map(({ runId }) => runId)).toEqual(["r1"]);
    expect(payload.goodExamples.map(({ runId }) => runId)).toEqual(["r4"]);
    expect(payload.traces[0]?.problem).toContain("stayed_pct 20 (median 50)");
    expect(payload.traces[0]?.problem).toContain("ctr 1 (median 5)");
  });

  // @spec INV-GEPA-009
  it("refuses below minRuns without recording a skip, and proposes automatically once the completing metric arrives", async () => {
    const test = await news(
      { enabled: true, everyRuns: 2, maxPerDay: 10 },
      {
        reward: rewardFormula,
        improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
      },
    );
    for (const id of ["r1", "r2", "r3", "r4"]) await test.article(id, 90);
    await measure(test, "r1", "stayed_pct", 20);
    await measure(test, "r2", "stayed_pct", 50);
    await measure(test, "r3", "stayed_pct", 80);

    expect(await test.refused()).toMatch(/3 of 4 runs measured/);
    await test.sweep(new Date());
    expect(test.proposals()).toBe(0);
    // Below minRuns is marked `later`, so no skip is recorded.
    expect(test.events("gepa_proposal_skipped")).toEqual([]);

    // The 4th metric completes the batch and triggers the automatic sweep.
    await measure(test, "r4", "stayed_pct", 90);
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);
  });

  // @spec INV-GEPA-009
  it("treats backdated observed_at as news via metric_recorded, and does not propose twice on the same measurements", async () => {
    const test = await news(
      { enabled: true, everyRuns: 1, maxPerDay: 10 },
      {
        reward: rewardFormula,
        improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
      },
    );
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    for (const id of ["r1", "r2", "r3", "r4", "r5"]) await test.article(id, 90);
    await measure(test, "r1", "stayed_pct", 20);
    await measure(test, "r2", "stayed_pct", 50);
    await measure(test, "r3", "stayed_pct", 60);
    await measure(test, "r4", "stayed_pct", 90);
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);

    const firstId = String(test.db.raw.prepare(`SELECT id FROM factory_runs WHERE factory_id = ? ORDER BY rowid DESC`).get(PROPOSAL_FACTORY_ID)?.["id"]);
    await run(cancelRun.run(test.deps, { runId: firstId }));

    // Second sweep without new metrics proposes nothing.
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);

    // Late metric with a heavily backdated observed_at still counts as news because metric_recorded is now.
    await pause();
    await measure(test, "r5", "stayed_pct", 10, { observedAt: "2020-01-01T00:00:00.000Z" });
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(2);
  });

  // @spec INV-GEPA-009, INV-GEPA-011
  it("does not spend on a second automatic proposal when only an out-of-window metric arrives", async () => {
    const test = await news(
      { enabled: true, everyRuns: 1, maxPerDay: 10 },
      {
        reward: { scoreWeight: 0, metrics: [{ metric: "stayed_pct", weight: 1, fullMarkAt: 100, afterHours: { from: 24, to: 48 } }] },
        improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
      },
    );
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    for (const [id, val] of [["r1", 20], ["r2", 50], ["r3", 60], ["r4", 90]] as const) {
      await test.article(id, 90);
      await measure(test, id, "stayed_pct", val, { lagHours: 36 });
    }
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);

    const firstId = String(test.db.raw.prepare(`SELECT id FROM factory_runs WHERE factory_id = ? ORDER BY rowid DESC`).get(PROPOSAL_FACTORY_ID)?.["id"]);
    await run(cancelRun.run(test.deps, { runId: firstId }));

    // A later snapshot outside afterHours (lagHours 72) does not change any winning measurement and must not pay for a second proposal.
    await pause();
    await measure(test, "r1", "stayed_pct", 15, { lagHours: 72 });
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);
    expect(test.events("gepa_proposal_skipped")).toHaveLength(1);
  });

  // @spec INV-GEPA-013, INV-GEPA-014
  it("handles equal rewards, deterministic ties, disjoint groups, and human overrides", async () => {
    // 1. Equal rewards -> nothing to learn from.
    const equal = await rewardFactory();
    for (const id of ["e1", "e2", "e3", "e4"]) {
      await equal.article(id, 90);
      await measure(equal, id, "stayed_pct", 50);
    }
    expect(await equal.refused()).toMatch(/do not differ in reward/i);

    // 2. Ties and disjoint groups (50% worst, 50% best on 4 runs = 2 + 2, no overlap, deterministic by id).
    const tied = await rewardFactory({
      improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 } },
    });
    for (const [id, val] of [["t-b", 30], ["t-a", 30], ["t-d", 80], ["t-c", 80]] as const) {
      await tied.article(id, 90);
      await measure(tied, id, "stayed_pct", val);
    }
    const tiedPayload = tied.inputOf((await tied.asked()).runId).payload;
    expect(tiedPayload.traces.map(({ runId }) => runId)).toEqual(["t-a", "t-b"]);
    expect(tiedPayload.goodExamples.map(({ runId }) => runId)).toEqual(["t-d", "t-c"]);
    const traceIds = new Set(tiedPayload.traces.map(({ runId }) => runId));
    for (const example of tiedPayload.goodExamples) expect(traceIds.has(example.runId)).toBe(false);

    // 3. Human overrides: marked good is never a lesson; marked bad is never a good example.
    const overridden = await rewardFactory({
      improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 } },
    });
    for (const [id, val] of [["h1", 10], ["h2", 20], ["h3", 80], ["h4", 95]] as const) {
      await overridden.article(id, 90);
      await measure(overridden, id, "stayed_pct", val);
    }
    await run(createAnnotation.run(overridden.deps, { runId: "h1", factoryId: "news", verdict: "good", reviewer: "sam" }));
    await run(createAnnotation.run(overridden.deps, { runId: "h4", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Clickbait" }));
    const overPayload = overridden.inputOf((await overridden.asked()).runId).payload;
    expect(overPayload.traces.map(({ runId }) => runId)).toEqual(["h2"]);
    expect(overPayload.goodExamples.map(({ runId }) => runId)).toEqual(["h3"]);
  });

  // @spec INV-GEPA-012
  it("never mixes arms in a reward cohort", async () => {
    const test = await rewardFactory();
    test.db.raw
      .prepare(`INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, trials, successes, reward_sum, updated_at) VALUES ('other', 'news', 'other', 'active', '{}', 0, 0, 0, 'then')`)
      .run();
    const runOn = async (armId: string, runId: string, stayed: number) => {
      await run(test.deps.queueAndon.pushBatch("default", { factoryId: "news", armId, items: [{ runId, title: runId, payloadJson: "{}" }] }));
      const attempt = await run(test.take(runId));
      await run(attempt.startStep("draft"));
      await run(attempt.finishStep("draft", ok({ value: `Text of ${runId}`, thread: {} }), { agents: [{ agent: "writer", instanceId: "claude" }] }));
      await run(attempt.judge("check", 90));
      await run(attempt.finish());
      await measure(test, runId, "stayed_pct", stayed);
    };
    // Arm `base`: 4 runs with stayed_pct 10, 20, 30, 40 (median 25).
    for (const [id, val] of [["b1", 10], ["b2", 20], ["b3", 30], ["b4", 40]] as const) await runOn("base", id, val);
    // Arm `other`: 4 runs with stayed_pct 60, 70, 80, 90 (median 75).
    for (const [id, val] of [["o1", 60], ["o2", 70], ["o3", 80], ["o4", 90]] as const) await runOn("other", id, val);

    const baseRun = await test.asked({ parentArmId: "base" });
    const basePayload = test.inputOf(baseRun.runId).payload;
    expect(basePayload.traces.map(({ runId }) => runId)).toEqual(["b1"]);
    expect(basePayload.goodExamples.map(({ runId }) => runId)).toEqual(["b4"]);
    expect(basePayload.traces[0]?.problem).toContain("median 25");

    await run(cancelRun.run(test.deps, { runId: baseRun.runId }));
    const otherRun = await test.asked({ parentArmId: "other" });
    const otherPayload = test.inputOf(otherRun.runId).payload;
    expect(otherPayload.traces.map(({ runId }) => runId)).toEqual(["o1"]);
    expect(otherPayload.goodExamples.map(({ runId }) => runId)).toEqual(["o4"]);
    expect(otherPayload.traces[0]?.problem).toContain("median 75");
  });

  // @spec INV-GEPA-008
  it("enforces per-run and total size limits in reward mode with long text in every field", async () => {
    const longMetric = `m_${"k".repeat(2_000)}`;
    const test = await news(
      { enabled: true, maxTraces: 50 },
      {
        reward: { scoreWeight: 0, metrics: [{ metric: longMetric, weight: 1, fullMarkAt: 100 }] },
        improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 } },
      },
    );
    const long = "z<".repeat(3_000);
    for (let i = 0; i < 20; i += 1) {
      const id = `lr-${String(i).padStart(2, "0")}`;
      await test.article(id, 85, { text: long, evidence: long });
      if (i < 10) await run(createAnnotation.run(test.deps, { runId: id, factoryId: "news", verdict: "bad", reviewer: "sam", note: long }));
      await measure(test, id, longMetric, i * 5);
    }
    const { payload } = test.inputOf((await test.asked()).runId);
    expect(payload.traces.length).toBeGreaterThan(0);
    expect(payload.goodExamples.length).toBeGreaterThan(0);
    for (const trace of payload.traces) expect(promptChars(trace)).toBeLessThanOrEqual(5_000);
    for (const example of payload.goodExamples) expect(promptChars(example)).toBeLessThanOrEqual(5_000);
    expect(promptChars(payload.traces) + promptChars(payload.goodExamples)).toBeLessThanOrEqual(30_000);
    const bare = reflectionPrompt({ ...payload, traces: [], goodExamples: [] }).length;
    expect(reflectionPrompt(payload).length - bare).toBeLessThanOrEqual(30_200);
  });

  it("collects a candidate arm from a stored proposal payload written before reward learning", async () => {
    const test = await news();
    await test.article("bad", 40);
    const { runId } = await test.asked();
    // Rewrite manifest payload to explicit legacy shape (no learnFrom, no goodExamples[].feedback).
    const row = test.runRow(runId);
    const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(row.manifest_json);
    const legacyManifest = JSON.stringify(manifest);
    test.db.raw.prepare(`UPDATE factory_runs SET manifest_json = ? WHERE id = ?`).run(legacyManifest, runId);
    await test.answer(runId);
    await test.sweep();
    expect(test.arms().find((arm) => arm["id"] === `arm_${runId}`)).toMatchObject({ status: "candidate" });
  });
});
