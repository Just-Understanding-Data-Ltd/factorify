/** Proposals on a real control plane: what they learn from, what limits them, and the arm they end as. */
import { defaultFactorifyConfig } from "@factorify/config";
import { pruneClosedRunHistory } from "@domains/factory-runs";
import { failureCode } from "@domains/factory-runs/testing";
import { ACCEPTED_STEP, promptChars, PROPOSAL_FACTORY_ID, reflectionPrompt } from "@factorify/optimizer";
import { acceptedBy } from "@factorify/sdk/protocol";
import { Effect, Schema } from "effect";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { must, run, tempDir } from "@factorify/testing/testing";
import { runMigrations } from "../platform/db/migrations";
import { requestProposal, sweepProposals } from "./gepa";
import { importControlPlane } from "./import";
import { registerVerticalPlugin } from "./plugins";
import { proposeUniqueTopics } from "./propose-topics";
import { factory, failed, ok } from "./run-workflow/testing";
import { agents, news, NOW } from "./testing";
import { listBandits, setBanditArmStatus } from "../features/bandits/use-cases";
import { createAnnotation } from "../features/annotations/use-cases";
import { resolveApproval } from "../features/approvals/use-cases";
import { listFactories } from "../features/factories/use-cases";
import { createProposal, getProposal } from "../features/proposals/use-cases";
import type { ControlPlaneDeps } from "../platform/use-case";
import { cancelRun } from "../features/runs/run-control";
import { getRun, resumeRun, spawnChildRun } from "../features/runs/use-cases";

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
    expect(made).toEqual({
      proposalId: runId,
      status: "queued",
      factoryId: "news",
      parentArmId: "base",
      agent: "writer",
      learntFromRuns: 1,
      cohortSize: 2,
      created: true,
      notice: null,
    });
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

  // @spec INV-GEPA-010
  it("takes a person's approval for a verdict on what was known by then, not on what a judge found later", async () => {
    const test = await news({ enabled: true, maxTraces: 20 }, { approvalMode: "needs_human_approve" });
    await test.reviewed("judged-later", ["draft", "approve", 40]);
    await test.reviewed("approved-later", ["draft", 40, "approve"]);
    await test.reviewed("good-in-the-end", ["draft", "approve", 40]);
    await run(createAnnotation.run(test.deps, { runId: "good-in-the-end", factoryId: "news", verdict: "good", reviewer: "sam" }));
    await test.reviewed("scored-since", ["draft", 90, "approve"]);
    await test.measure("scored-since", "score", 30);
    expect(["judged-later", "approved-later", "good-in-the-end", "scored-since"].map((runId) => test.runRow(runId).status)).toEqual(["failed", "passed", "failed", "passed"]);
    const { payload } = test.inputOf((await test.asked()).runId);
    expect(payload.traces.map(({ runId, problem, score }) => [runId, problem, score])).toEqual([
      ["scored-since", "below the pass mark", 30],
      ["judged-later", "below the pass mark", 40],
    ]);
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
  it("gives good examples only the room that the lessons leave", async () => {
    const test = await news({ enabled: true, maxTraces: 50 });
    for (let n = 0; n < 20; n += 1) await test.article(`r${n}`, 10, { text: "x".repeat(1_235), evidence: "y".repeat(50) });
    for (let n = 0; n < 3; n += 1) await test.article(`g${n}`, 95, { text: "z".repeat(5_000) });
    const { traces, goodExamples } = test.inputOf((await test.asked()).runId).payload;
    // The third example would fit by itself, and not with the others.
    expect(goodExamples).toHaveLength(2);
    expect(promptChars(traces) + promptChars(goodExamples)).toBeLessThanOrEqual(30_000);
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
  it("makes no second one beside the one under way when the work of another control plane was brought in meanwhile", async () => {
    const root = tempDir();
    const [theirs, dbPath] = [join(root, "theirs.db"), join(root, "ours.db")];
    const other = await news({ enabled: true }, {}, theirs);
    await other.article("their-bad", 40);
    const decided = await other.asked();
    await other.answer(decided.runId);
    await other.sweep();
    other.db.raw.close();
    const before = await news({ enabled: true }, {}, dbPath);
    await before.article("our-bad", 40);
    const { runId } = await before.asked();
    const { artifactsRoot } = before.deps;
    before.db.raw.close();
    await run(importControlPlane({ from: theirs, files: other.deps.artifactsRoot, dbPath, artifactsRoot, apply: true }));
    const after = await news({ enabled: true }, {}, dbPath);
    expect(after.proposals()).toBe(2);
    expect(await after.refused()).toMatch(`A proposal for "news" is under way already: run ${runId}`);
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

  // @spec INV-GEPA-017
  it("answers a request that is sent again with the proposal that another control plane made of it a moment earlier", async () => {
    const path = join(tempDir(), "control-plane.db");
    const [a, b] = [await news({ enabled: true }, {}, path), await news({ enabled: true }, {}, path)];
    await a.article("bad", 40);
    const request = { factoryId: "news", idempotencyKey: "monday" };
    const byB: Array<string> = [];
    const deps = heldUp(a.deps, async () => void byB.push((await run(createProposal.run(b.deps, request))).proposalId));
    expect(await run(createProposal.run(deps, request))).toMatchObject({ proposalId: byB[0], created: false });
    expect([byB.length, a.proposals()]).toEqual([1, 1]);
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
      failureCode(proposeUniqueTopics(deps, "default", { factoryId, topics: [{ title: "t", payloadJson: "{}" }] })),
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
    const twoGood = async (n: number) => {
      await test.article(`g${n}a`, 95);
      await test.article(`g${n}b`, 95);
      await test.sweepNow();
    };
    await test.article("bad", 40);
    await twoGood(0);
    await test.cancelLast();
    for (const n of [1, 2, 3]) await twoGood(n);
    expect(test.proposals()).toBe(1);
    const skipped = test.events("gepa_proposal_skipped");
    expect(skipped).toHaveLength(3);
    expect(skipped[0]?.["payload_json"]).toContain("nothing new to learn from");
    // A person may ask all the same.
    await test.asked({}, new Date());
    await test.cancelLast();
    // What a person says now about an old run is new.
    await run(createAnnotation.run(test.deps, { runId: "g1a", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Dull" }));
    await twoGood(4);
    expect(test.proposals()).toBe(3);
  });

  // @spec INV-GEPA-009
  it("waits for as many new runs after a proposal too, and says that nobody asked for it", async () => {
    const test = await news({ enabled: true, everyRuns: 2, maxPerDay: 100 });
    const after = async (...runIds: ReadonlyArray<string>) => {
      for (const runId of runIds) await test.article(runId, 40);
      await test.sweepNow();
      return test.proposals();
    };
    expect(await after("r1", "r2")).toBe(1);
    expect(await run(getProposal.run(test.deps, { proposalId: test.lastProposal() }))).toMatchObject({ triggeredBy: "system:gepa" });
    await test.cancelLast();
    expect(await after("r3")).toBe(1);
    expect(await after("r4")).toBe(2);
  });

  // @spec INV-GEPA-009, INV-GEPA-019
  it("lets the agents take turns, and takes what one learnt from for new to the next", async () => {
    const test = await news({ enabled: true, everyRuns: 1, maxPerDay: 100 }, { improve: { agents: ["writer", "critic"] } });
    const asked: Array<string> = [];
    // At the second it is the critic's turn, although the writer has something new to learn from as well.
    for (const [runId, score] of [["bad", 40], ["worse", 10], ["fine", 95]] as const) {
      await test.article(runId, score);
      await test.sweepNow();
      asked.push(test.inputOf(test.lastProposal()).payload.agent);
      await test.cancelLast();
    }
    expect([test.proposals(), asked]).toEqual([3, ["writer", "critic", "writer"]]);
  });

  // @spec INV-GEPA-009
  it("takes what was learnt from one arm for no news of another", async () => {
    const test = await news({ enabled: true, everyRuns: 1, maxPerDay: 100 });
    await test.article("bad", 40);
    test.addArm("other", "retired");
    await run(test.deps.queueAndon.pushBatch("default", { factoryId: "news", armId: "other", items: [{ runId: "o1", title: "o1", payloadJson: "{}" }] }));
    const attempt = await run(test.take("o1"));
    await run(attempt.startStep("check", "eval"));
    await run(attempt.finishStep("check", ok({ score: 10, note: "Dull" }), { kind: "eval", score: 10, blockers: 0 }));
    await run(attempt.finish());
    await test.asked({ parentArmId: "other" }, new Date());
    await test.cancelLast();
    await test.article("fine", 95);
    await test.sweepNow();
    expect(test.proposals()).toBe(2);
    expect(test.inputOf(test.lastProposal()).payload).toMatchObject({ parentArmId: "base", traces: [{ runId: "bad" }] });
  });

  it("does not count a run again because it was annotated", async () => {
    const test = await news({ enabled: true, everyRuns: 2 });
    for (const runId of ["a", "b"]) await test.article(runId, 95);
    await test.sweepNow();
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
    const runId = test.lastProposal();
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

  // Such a run ends with an event of its own, which was not in the list that proposals went by.
  // @spec INV-GEPA-009
  it("counts and learns from a run that a judge turned down before its worker went away for good", async () => {
    const test = await news({ enabled: true, everyRuns: 3 });
    await run(Effect.gen(function* () {
      yield* test.push("lost", "news");
      const attempt = yield* test.take("lost");
      yield* attempt.startStep("draft");
      yield* attempt.finishStep("draft", ok({ value: "Text", thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), { agents: [{ agent: "writer", instanceId: "claude" }] });
      yield* attempt.judge("check", 40);
      const retry = { ...defaultFactorifyConfig.retry, maxAttempts: 1 };
      // Its lease has run out by then.
      yield* test.deps.dispatch.reclaimStaleWorkers({ ttlSec: 3_600, retry, now: new Date(Date.now() + 600_000) });
    }));
    expect(test.runRow("lost")).toMatchObject({ status: "failed", rubric_score: 40 });
    expect(test.events("run_dead_lettered")).toMatchObject([{ run_id: "lost" }]);
    await test.article("good-1", 95);
    await test.article("good-2", 95);
    await test.sweepNow();
    expect({ proposals: test.proposals(), skipped: test.events("gepa_proposal_skipped") }).toEqual({ proposals: 1, skipped: [] });
  });

  it("looks again only after as many new runs when there was nothing to learn from", async () => {
    const test = await news({ enabled: true, everyRuns: 2 });
    await test.article("r1", 95);
    await test.article("r2", 95);
    for (let i = 0; i < 3; i += 1) await test.sweepNow();
    const skipped = test.events("gepa_proposal_skipped");
    expect(skipped).toMatchObject([{ factory_id: "news" }]);
    expect(skipped[0]?.["payload_json"]).toContain("nothing to learn from");
    expect(test.proposals()).toBe(0);
    await test.article("r3", 40);
    await test.sweep(new Date());
    expect(test.proposals()).toBe(0);
    await test.article("r4", 95);
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);
  });
});

describe("from an accepted proposal to its arm", () => {
  // @spec INV-GEPA-002
  it("keeps the agent's other settings, such as its model", async () => {
    const test = await news();
    const writer = { model: "opus", reasoning: "high", instructions: "Be brief." };
    test.db.raw.prepare(`UPDATE bandit_arms SET config_json = ? WHERE id = 'base'`).run(JSON.stringify({ tone: "dry", agents: { writer } }));
    await test.article("bad", 40);
    const { runId } = await test.asked();
    await test.answer(runId);
    await test.sweep();
    const config = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(test.arms()[1]?.["config_json"]);
    expect(config).toMatchObject({ tone: "dry", agents: { writer: { ...writer, instructions: "Write in Markdown. Lead with the point." } } });
  });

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

  // @spec INV-WF-127
  it("makes no arm that the factory's workflow cannot read, and asks for no proposal for one", async () => {
    const test = await news();
    await test.article("bad", 40);
    const { runId } = await test.asked();
    await test.answer(runId);
    // The workflow has a new version by then, of which an arm has to set more.
    await test.load({ schemas: { settings: acceptedBy(Schema.Struct({ tone: Schema.String, words: Schema.Int })) } });
    await test.sweep();
    expect(test.arms()).toHaveLength(1);
    const why = `does not fit the settings of "news": Missing key at ["words"]`;
    expect(String(test.events("gepa_candidate_refused")[0]?.["payload_json"])).toContain(JSON.stringify(`Its parent, the arm "base", ${why}`));
    expect(await test.refused()).toBe(`The arm "base" ${why}. Retire it, and improve one that fits`);
    expect(test.proposals()).toBe(1);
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
    const made = await run(createProposal.run(test.deps, { factoryId: "news" }));
    expect(made).toMatchObject({ ok: true, agent: "writer", status: "queued" });
    expect(made.runId).toMatch(/^run_gepa_/);
  });

  it("shows with a candidate what its agent is told now, which may have changed since the proposal was made", async () => {
    const test = await news();
    await test.article("bad", 40);
    const { runId } = await test.asked();
    await test.answer(runId);
    await test.sweep();
    const shown = async () => {
      const { arms } = await run(listBandits.run(test.deps, { factoryId: "news" }));
      const { instructionsBefore, instructionsNow, instructionsAfter } = await run(getProposal.run(test.deps, { proposalId: runId }));
      const { before, now, after } = must(arms.find(({ id }) => id === `arm_${runId}`)?.proposal, "the candidate of the proposal");
      expect([instructionsBefore, instructionsNow, instructionsAfter]).toEqual([before, now, after]);
      return { before, now };
    };
    const before = "Write in Markdown.";
    expect(await shown()).toEqual({ before, now: before });
    // Somebody adds a rule to the vertical and loads it again.
    await test.load({ agents: [{ name: "writer", instructions: "Write in Markdown. Never name a price." }, { name: "critic" }] });
    expect(await shown()).toEqual({ before, now: "Write in Markdown. Never name a price." });
    test.db.raw.prepare(`UPDATE bandit_arms SET config_json = '{"agents":{"writer":{"instructions":"Be brief."}}}' WHERE id = 'base'`).run();
    expect(await shown()).toEqual({ before, now: "Be brief." });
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
  it("shows its factory, rubric and runs nowhere among those that people work with, only to whoever asks for them", async () => {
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
    expect((await run(test.deps.runList.page({ limit: 50 }))).runs.map(({ id }) => id)).not.toContain(runId);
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
