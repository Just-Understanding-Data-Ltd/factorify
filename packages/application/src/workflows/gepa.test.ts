/** Proposals on a real control plane: what they learn from, what limits them, and the arm they end as. */
import { describe, expect, it } from "@effect/vitest";
import { defaultFactorifyConfig } from "@factorify/config";
import { pruneClosedRunHistory } from "@domains/factory-runs";
import { failureCode } from "@domains/factory-runs/testing";
import { ACCEPTED_STEP, promptChars, PROPOSAL_FACTORY_ID, reflectionPrompt } from "@factorify/optimizer";
import { acceptedBy } from "@factorify/sdk/protocol";
import { Effect, Schema } from "effect";
import { join } from "node:path";
import { must, tempDir } from "@factorify/testing/testing";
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
const heldUp = <A, E>(deps: ControlPlaneDeps, meanwhile: Effect.Effect<A, E>): ControlPlaneDeps => {
  let isHeld = true;
  const untilThen = Effect.suspend(() => {
    if (!isHeld) return Effect.void;
    isHeld = false;
    return Effect.asVoid(Effect.orDie(meanwhile));
  });
  return {
    ...deps,
    rubrics: { ...deps.rubrics, list: () => Effect.tap(deps.rubrics.list(), () => untilThen) },
    arms: { ...deps.arms, list: (factoryId) => Effect.tap(deps.arms.list(factoryId), () => untilThen) },
  };
};

describe("asking for a proposal", () => {
  // @spec INV-GEPA-001
  it.effect("does nothing while it is off: no run, no factory, no arm, and it says what to switch on", () => Effect.gen(function* () {
    const off = yield* news(defaultFactorifyConfig.gepa);
    yield* off.article("r1", 40);
    const before = off.db.raw.prepare(`SELECT (SELECT COUNT(*) FROM factories) AS f, (SELECT COUNT(*) FROM queues) AS q, (SELECT COUNT(*) FROM factory_events) AS e`).get();
    expect(yield* off.refused()).toMatch(/Set enabled = true under \[gepa\] in config\.toml/);
    yield* off.sweep();
    expect(off.db.raw.prepare(`SELECT (SELECT COUNT(*) FROM factories) AS f, (SELECT COUNT(*) FROM queues) AS q, (SELECT COUNT(*) FROM factory_events) AS e`).get()).toEqual(before);
    expect(off.proposals()).toBe(0);
    expect(off.arms()).toHaveLength(1);
    const { gepa } = yield* listBandits.run(off.deps, {});
    expect(gepa.enabled).toBe(false);
    expect(gepa.howToEnable).toContain("[gepa]");
  }));

  // @spec INV-GEPA-001
  it.effect("makes no arm of a proposal that has ended while it is off, and makes it once it is on again", () => Effect.gen(function* () {
    const path = join(tempDir(), "control-plane.db");
    const on = yield* news({ enabled: true }, {}, path);
    yield* on.article("bad", 40);
    const { runId } = yield* on.asked();
    yield* on.answer(runId);
    const off = yield* news(defaultFactorifyConfig.gepa, {}, path);
    const told = () => [...on.events("gepa_candidate_created"), ...on.events("gepa_candidate_refused"), ...on.events("gepa_proposal_skipped")];
    yield* off.sweep();
    expect([off.arms().length, told()]).toEqual([1, []]);
    expect(yield* failureCode(off.push("by_hand", PROPOSAL_FACTORY_ID))).toBe("bad_request");
    yield* on.sweep();
    expect([on.arms().length, told()]).toMatchObject([2, [{ run_id: runId }]]);
    expect(on.proposals()).toBe(1);
  }));

  // @spec INV-GEPA-001
  it.effect("refuses a factory that did not opt in, and an agent it did not name, says what to add, and leaves nothing behind", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true }, {});
    yield* test.article("r1", 40);
    expect(yield* test.refused({ agent: "critic" })).toMatch(/improve\.agents of "news" does not list "critic"\. It lists: writer/);
    expect(yield* test.refused({ parentArmId: "nobody" })).toMatch(/no arm "nobody"/);
    expect(yield* requestProposal(test.deps, { factoryId: "fac", actor: "operator", now: NOW }).pipe(Effect.flip, Effect.map(({ message }) => message))).toMatch(/Add improve: \{ agents/);
    // Its own factory has no `improve`, so it never works on itself.
    expect(yield* requestProposal(test.deps, { factoryId: PROPOSAL_FACTORY_ID, actor: "operator", now: NOW }).pipe(Effect.flip, Effect.map(({ message }) => message))).toMatch(/There is no factory|has not opted in/);
    expect(test.proposals()).toBe(0);
    expect(test.own()).toEqual({ factories: 0, queues: 0 });
  }));

  it.effect("refuses a proposer that cannot answer before anything is spent", () => Effect.gen(function* () {
    const nobody = yield* news({ enabled: true, provider: "nobody" });
    expect(yield* nobody.refused()).toMatch(/"nobody" is not one of the providers/);
    const level = yield* news({ enabled: true, reasoning: "extreme" });
    expect(yield* level.refused()).toMatch(/\[gepa\] in config\.toml cannot be used/);
    const off = yield* news();
    yield* off.article("bad", 40);
    yield* off.deps.providerCredentials.updateProvider("claude", { enabled: false });
    expect(yield* off.refused()).toMatch(/"claude" is turned off/);
    expect(off.proposals()).toBe(0);
  }));

  it.effect("says so when no online worker can carry it out, in the answer, in the list and to whoever asks next", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.article("bad", 40);
    yield* test.register("other", { workflows: ["factorify-gepa@1"], capabilities: ["agent:codex"] });
    const { runId, notice } = yield* test.asked();
    expect(notice).toMatch(/No online worker can ask "claude"/);
    expect(yield* test.refused()).toMatch(/under way already: run run_gepa_\w+\. No online worker can ask "claude"/);
    const shown = () => Effect.map(listBandits.run(test.deps, { factoryId: "news" }), ({ gepa }) => gepa.factories[0]?.proposal);
    expect(yield* shown()).toMatchObject({ runId, status: "queued", notice });
    yield* test.register("able", { workflows: ["factorify-gepa@1"], capabilities: ["agent:claude"] });
    expect(yield* shown()).toMatchObject({ runId, status: "queued", notice: null });
  }));

  it.effect("freezes in its input what the arm says now, what must stay, and who proposes", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, model: "opus", reasoning: "high" });
    yield* test.article("bad", 40, { evidence: "The point is in the last line", text: "Long story" });
    yield* test.article("good", 95, { text: "Short and clear" });
    yield* test.register("able", { workflows: ["factorify-gepa@1"], capabilities: ["agent:claude"] });
    const { runId, ...made } = yield* test.asked();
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
  }));

  // @spec INV-GEPA-005
  it.effect("counts for no bandit", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.article("bad", 40);
    const before = test.arms();
    yield* test.answer((yield* test.asked()).runId);
    expect(test.arms()).toEqual(before);
    expect(test.db.raw.prepare(`SELECT COUNT(*) AS n FROM bandit_arms WHERE factory_id = ?`).get(PROPOSAL_FACTORY_ID)).toMatchObject({ n: 0 });
  }));
});

describe("what a proposal learns from", () => {
  it.effect("learns from work that a judge or a person turned down", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, maxTraces: 20 });
    yield* test.article("judged", 40);
    yield* test.article("blocked", 90, { blockers: 1 });
    yield* test.article("marked", 90);
    yield* createAnnotation.run(test.deps, { runId: "marked", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Wrong tone", tags: ["tone"] });
    yield* test.article("overruled", 50);
    yield* createAnnotation.run(test.deps, { runId: "overruled", factoryId: "news", verdict: "good", reviewer: "sam" });
    yield* test.article("fine", 90);
    const { payload } = test.inputOf((yield* test.asked()).runId);
    const problems = Object.fromEntries(payload.traces.map((trace) => [trace.runId, trace.problem]));
    expect(problems).toEqual({ judged: "below the pass mark", blocked: "stopped by a hard blocker", marked: "marked bad by a person" });
    expect(payload.traces.find(({ runId }) => runId === "marked")?.notes).toEqual(["Wrong tone #tone"]);
    expect(payload.goodExamples.map(({ runId }) => runId)).toEqual(["fine"]);
  }));

  // @spec INV-GEPA-010
  it.effect("does not learn from a run for which nobody judged the work, whatever it failed with", () => Effect.gen(function* () {
    const test = yield* news();
    const errors = ["defect", "provider_rate_limit_claude", "command_exit_1", "answer_does_not_fit", "rubric_unreadable", "elevenlabs_http_401", "media_refused", "no_verdict", "failed", "TimeoutError", "UnknownError", "shop_unreachable", "too_many_words"];
    for (const error of errors) yield* test.article(`run-${error}`, 0, { error });
    expect(yield* test.refused()).toMatch(/nothing to learn from/);
  }));

  // @spec INV-GEPA-010
  it.effect("takes a person's approval for a verdict on what was known by then, not on what a judge found later", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, maxTraces: 20 }, { approvalMode: "needs_human_approve" });
    yield* test.reviewed("judged-later", ["draft", "approve", 40]);
    yield* test.reviewed("approved-later", ["draft", 40, "approve"]);
    yield* test.reviewed("good-in-the-end", ["draft", "approve", 40]);
    yield* createAnnotation.run(test.deps, { runId: "good-in-the-end", factoryId: "news", verdict: "good", reviewer: "sam" });
    yield* test.reviewed("scored-since", ["draft", 90, "approve"]);
    yield* test.measure("scored-since", "score", 30);
    expect(["judged-later", "approved-later", "good-in-the-end", "scored-since"].map((runId) => test.runRow(runId).status)).toEqual(["failed", "passed", "failed", "passed"]);
    const { payload } = test.inputOf((yield* test.asked()).runId);
    expect(payload.traces.map(({ runId, problem, score }) => [runId, problem, score])).toEqual([
      ["scored-since", "below the pass mark", 30],
      ["judged-later", "below the pass mark", 40],
    ]);
  }));

  it.effect("finds a lesson behind many newer runs that are none", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, maxTraces: 1 });
    yield* test.article("bad", 40);
    // Turned down, but with nothing left to read: their history is pruned.
    for (let i = 0; i < 30; i += 1) {
      yield* test.push(`bare-${i}`, "news");
      const attempt = yield* test.take(`bare-${i}`);
      yield* attempt.judge("check", 10);
      yield* attempt.finish();
    }
    expect(test.inputOf((yield* test.asked()).runId).payload.traces.map(({ runId }) => runId)).toEqual(["bad"]);
  }));

  // @spec INV-GEPA-010
  it.effect("learns nothing from a run whose history was pruned, unless a person said what was wrong", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.article("bad", 40);
    const prune = () => pruneClosedRunHistory(test.db.orm, { now: new Date(Date.now() + 100 * 86_400_000), retainDays: 30, batchSize: 50 });
    yield* prune();
    expect(yield* test.refused()).toMatch(/nothing to learn from/);
    yield* createAnnotation.run(test.deps, { runId: "bad", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Too long" });
    expect(test.inputOf((yield* test.asked()).runId).payload.traces).toEqual([
      { runId: "bad", title: "bad", problem: "marked bad by a person", score: 40, findings: [], notes: ["Too long"] },
    ]);
  }));

  it.effect("gives with a draft what was found in that draft, not in an earlier one", () => Effect.gen(function* () {
    const test = yield* news();
    const drafts = (runId: string, scores: ReadonlyArray<number | undefined>) => Effect.gen(function* () {
      yield* test.push(runId, "news");
      const attempt = yield* test.take(runId);
      for (const [n, score] of scores.entries()) {
        yield* attempt.startStep(`draft-${n}`);
        yield* attempt.finishStep(`draft-${n}`, ok({ value: `Draft ${n}`, thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), { agents: [{ agent: "writer", instanceId: "claude" }] });
        if (score === undefined) return yield* attempt.finish(failed("provider_down"));
        const criteria = [{ id: "clear", score, passed: score >= 80, evidence: `About draft ${n}` }];
        yield* attempt.startStep(`check-${n}`, "eval");
        yield* attempt.finishStep(`check-${n}`, ok({ score, blockers: 0, note: `Note ${n}`, passed: score >= 80, criteria }), { kind: "eval", score, blockers: 0 });
      }
      return yield* attempt.finish();
    });
    yield* drafts("marked", [40, 95]);
    yield* createAnnotation.run(test.deps, { runId: "marked", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Off topic" });
    // Nobody judged the second draft, so nothing is known against it.
    yield* drafts("crashed", [40, undefined]);
    const { payload } = test.inputOf((yield* test.asked()).runId);
    expect(payload.traces).toEqual([
      { runId: "marked", title: "marked", problem: "marked bad by a person", score: 95, findings: ["Note 1"], notes: ["Off topic"], output: "Draft 1" },
    ]);
  }));

  it.effect("shows the version a reviewer sent back, with the reviewer's note", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.push("r1", "news");
    const by = { agents: [{ agent: "writer", instanceId: "claude" }] };
    const first = yield* test.take("r1");
    yield* first.startStep("draft");
    yield* first.finishStep("draft", ok({ value: "First", thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), by);
    yield* test.load({ approvalMode: "needs_human_approve" });
    yield* first.ask({ kind: "review", name: "approve", rewindTo: "draft" });
    yield* first.waitFor("approve");
    yield* resolveApproval.run(test.deps, { approvalId: yield* test.gate("r1", "approve"), decision: "rewind", reviewer: "sam", note: "Say who said so" });
    const second = yield* test.take("r1");
    yield* second.startStep("draft");
    yield* second.finishStep("draft", ok({ value: "Second", thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), by);
    yield* second.finish();
    const { payload } = test.inputOf((yield* test.asked()).runId);
    expect(payload.traces).toMatchObject([{ problem: "sent back by a reviewer", notes: ["Say who said so"], output: "First" }]);
  }));

  it.effect("refuses when there is nothing to learn from, and spends nothing", () => Effect.gen(function* () {
    const test = yield* news();
    expect(yield* test.refused()).toMatch(/nothing to learn from/);
    yield* test.article("fine", 95);
    yield* test.article("limit", 0, { error: "provider_rate_limit_claude" });
    expect(yield* test.refused()).toMatch(/nothing to learn from/);
    expect(test.proposals()).toBe(0);
  }));

  it.effect("takes no more runs than it may", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, maxTraces: 3 });
    for (const runId of ["r1", "r2", "r3", "r4"]) yield* test.article(runId, 10);
    expect(test.inputOf((yield* test.asked()).runId).payload.traces).toHaveLength(3);
  }));

  // @spec INV-GEPA-008
  it.effect("gives good examples only the room that the lessons leave", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, maxTraces: 50 });
    for (let n = 0; n < 20; n += 1) yield* test.article(`r${n}`, 10, { text: "x".repeat(1_235), evidence: "y".repeat(50) });
    for (let n = 0; n < 3; n += 1) yield* test.article(`g${n}`, 95, { text: "z".repeat(5_000) });
    const { traces, goodExamples } = test.inputOf((yield* test.asked()).runId).payload;
    // The third example would fit by itself, and not with the others.
    expect(goodExamples).toHaveLength(2);
    expect(promptChars(traces) + promptChars(goodExamples)).toBeLessThanOrEqual(30_000);
  }));

  // @spec INV-GEPA-008
  it.effect.each([
    ["plain text", "x"],
    ["text that is escaped", "<"],
    ["control characters", "\u0001"],
    ["characters of two halves", "a\u{1F600}\u{1F600}"],
  ] as const)("sends no more than it may of %s, everywhere it can stand", ([_name, unit]) => Effect.gen(function* () {
    const test = yield* news({ enabled: true, maxTraces: 50 });
    const long = unit.repeat(5_000);
    for (let i = 0; i < 12; i += 1) {
      yield* test.article(`r${i}`, 10, { evidence: long, text: long });
      for (let n = 0; n < 3; n += 1) yield* createAnnotation.run(test.deps, { runId: `r${i}`, factoryId: "news", verdict: "bad", reviewer: "sam", note: long });
    }
    for (let i = 0; i < 3; i += 1) yield* test.article(`g${i}`, 95, { text: long });
    const { payload } = test.inputOf((yield* test.asked()).runId);
    expect(payload.traces.length).toBeGreaterThan(3);
    expect(payload.goodExamples.length).toBeGreaterThan(0);
    for (const trace of payload.traces) expect(promptChars(trace)).toBeLessThanOrEqual(5_000);
    expect(promptChars(payload.traces) + promptChars(payload.goodExamples)).toBeLessThanOrEqual(30_000);
    const bare = reflectionPrompt({ ...payload, traces: [], goodExamples: [] }).length;
    expect(reflectionPrompt(payload).length - bare).toBeLessThanOrEqual(30_200);
    expect(JSON.stringify(payload)).not.toMatch(/\\ud83d(?!\\ude00)/);
  }));
});

describe("what limits proposals", () => {
  // @spec INV-GEPA-004
  it.effect("makes one at a time for a factory, and no more than a UTC day allows, however many ask at once", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, maxPerDay: 2 });
    yield* test.article("bad", 40);
    const day = (iso: string) => new Date(iso);
    const together = yield* Effect.forEach([1, 2, 3], () => test.refused({}, day("2026-03-01T22:00:00Z")), { concurrency: "unbounded" });
    expect(together.filter((said) => said.startsWith("asked"))).toHaveLength(1);
    expect(together.filter((said) => said.includes("under way already"))).toHaveLength(2);
    const other = factory("other", { defaultRubricId: "news-rubric", agents, improve: { agents: ["writer"] } });
    const arm = (id: string) => ({ id: `${id}-arm`, factoryId: id, slug: "a", status: "active" as const, configJson: "{}" });
    yield* registerVerticalPlugin(test.db, { id: "more", name: "M", version: "1", rubrics: [], factories: [other, { ...other, id: "third" }], arms: [arm("other"), arm("third")] });
    for (const factoryId of ["other", "third"]) yield* test.article(`${factoryId}-run`, 10, { factoryId });
    const askFor = (factoryId: string, at: string) =>
      requestProposal(test.deps, { factoryId, actor: "operator", now: day(at) }).pipe(Effect.match({ onSuccess: () => "asked", onFailure: ({ message }) => message }));
    // Two places a day, one taken: the other goes to whoever comes first.
    const rest = yield* Effect.all([askFor("other", "2026-03-01T23:59:00Z"), askFor("third", "2026-03-01T23:59:00Z")], { concurrency: "unbounded" });
    expect(rest.filter((said) => said === "asked")).toHaveLength(1);
    expect(rest.filter((said) => said.includes("max_per_day"))).toHaveLength(1);
    expect(yield* askFor("third", "2026-03-02T00:00:00Z")).toBe("asked");
  }));

  // @spec INV-GEPA-004
  it.effect("makes one when two control planes on one database are asked at once", () => Effect.gen(function* () {
    const path = join(tempDir(), "control-plane.db");
    const a = yield* news({ enabled: true }, {}, path);
    const b = yield* news({ enabled: true }, {}, path);
    yield* a.article("bad", 40);
    const said = yield* Effect.forEach([a, b, a, b], (test) => test.refused(), { concurrency: "unbounded" });
    expect(said.filter((one) => one.startsWith("asked"))).toHaveLength(1);
    expect(a.proposals()).toBe(1);
  }));

  // @spec INV-GEPA-004
  it.effect("makes no second one beside the one under way when the work of another control plane was brought in meanwhile", () => Effect.gen(function* () {
    const root = tempDir();
    const [theirs, dbPath] = [join(root, "theirs.db"), join(root, "ours.db")];
    const other = yield* news({ enabled: true }, {}, theirs);
    yield* other.article("their-bad", 40);
    const decided = yield* other.asked();
    yield* other.answer(decided.runId);
    yield* other.sweep();
    other.db.raw.close();
    const before = yield* news({ enabled: true }, {}, dbPath);
    yield* before.article("our-bad", 40);
    const { runId } = yield* before.asked();
    const { artifactsRoot } = before.deps;
    before.db.raw.close();
    yield* importControlPlane({ from: theirs, files: other.deps.artifactsRoot, dbPath, artifactsRoot, apply: true });
    const after = yield* news({ enabled: true }, {}, dbPath);
    expect(after.proposals()).toBe(2);
    expect(yield* after.refused()).toMatch(`A proposal for "news" is under way already: run ${runId}`);
  }));

  // @spec INV-GEPA-004
  it.effect("checks its limits in the transaction that makes the run, so that another control plane cannot come between", () => Effect.gen(function* () {
    const other = factory("other", { defaultRubricId: "news-rubric", agents, improve: { agents: ["writer"] } });
    const late = (factoryId: string) => Effect.gen(function* () {
      const path = join(tempDir(), "control-plane.db");
      const a = yield* news({ enabled: true, maxPerDay: 1 }, {}, path);
      const b = yield* news({ enabled: true, maxPerDay: factoryId === "news" ? 9 : 1 }, {}, path);
      yield* registerVerticalPlugin(a.db, { id: "more", name: "M", version: "1", rubrics: [], factories: [other], arms: [{ id: "other-arm", factoryId: "other", slug: "a", status: "active", configJson: "{}" }] });
      for (const id of ["news", "other"]) yield* a.article(`${id}-bad`, 40, { factoryId: id });
      const byB: Array<string> = [];
      const deps = heldUp(a.deps, Effect.map(b.asked(), ({ factoryId }) => byB.push(factoryId)));
      const { message } = yield* Effect.flip(requestProposal(deps, { factoryId, actor: "operator", now: NOW }));
      expect([byB, a.proposals()]).toEqual([["news"], 1]);
      return message;
    });
    expect(yield* late("news")).toContain("under way already");
    expect(yield* late("other")).toContain("max_per_day");
  }));

  // @spec INV-GEPA-017
  it.effect("answers a request that is sent again with the proposal that another control plane made of it a moment earlier", () => Effect.gen(function* () {
    const path = join(tempDir(), "control-plane.db");
    const [a, b] = [yield* news({ enabled: true }, {}, path), yield* news({ enabled: true }, {}, path)];
    yield* a.article("bad", 40);
    const request = { factoryId: "news", idempotencyKey: "monday" };
    const byB: Array<string> = [];
    const deps = heldUp(a.deps, Effect.map(createProposal.run(b.deps, request), ({ proposalId }) => byB.push(proposalId)));
    expect(yield* createProposal.run(deps, request)).toMatchObject({ proposalId: byB[0], created: false });
    expect([byB.length, a.proposals()]).toEqual([1, 1]);
  }));

  // @spec INV-GEPA-004
  it.effect("is the only one that starts proposal runs: a push, a topic, a schedule, a webhook and a child run cannot", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, maxPerDay: 1 });
    yield* test.article("bad", 40);
    yield* test.answer((yield* test.asked()).runId);
    yield* test.sweep();
    const { deps } = test;
    const factoryId = PROPOSAL_FACTORY_ID;
    yield* test.push("parent", "news");
    yield* deps.schedules.createSchedule({ id: "sch", name: "Nightly", factoryId, cronExpr: "0 0 * * *" });
    const refusals = yield* Effect.all([
      failureCode(test.push("by_hand", factoryId)),
      failureCode(proposeUniqueTopics(deps, "default", { factoryId, topics: [{ title: "t", payloadJson: "{}" }] })),
      failureCode(deps.webhooks.createTrigger({ name: "Hook", factoryId })),
      failureCode(spawnChildRun.run(deps, { parentRunId: "parent", parentStageId: "draft", factoryId, title: "Child", payloadJson: "{}" })),
      failureCode(deps.schedules.triggerScheduleNow("sch")),
    ], { concurrency: "unbounded" });
    expect(refusals).toEqual(Array(5).fill("bad_request"));
    test.db.raw.exec(`UPDATE workflow_schedules SET next_run_at = '2026-01-01T00:00:00.000Z'`);
    const [tick] = yield* deps.schedules.tickDueSchedules(new Date("2026-01-01T00:00:01.000Z"), 60);
    expect(tick).toMatchObject({ outcome: "skipped", createdRunIds: [] });
    expect((yield* deps.schedules.getSchedule("sch"))?.last_error).toContain("asking for a proposal");
    expect(test.proposals()).toBe(1);
  }));

  // @spec INV-GEPA-004
  it.effect("never resumes a proposal, whatever became of it, so none is paid for twice", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, maxPerDay: 9 });
    yield* test.article("bad", 40);
    const resumed = (runId: string, fromStage?: string) =>
      resumeRun.run(test.deps, { runId, ...(fromStage ? { fromStage } : {}) }).pipe(Effect.match({ onSuccess: () => "resumed", onFailure: ({ code, message }) => `${code}: ${message}` }));
    const refusal = /^conflict: .*GEPA proposal, which is never resumed.*Ask for a new one$/;
    const { runId } = yield* test.asked();
    yield* test.answer(runId);
    expect(yield* resumed(runId, ACCEPTED_STEP)).toMatch(refusal);
    yield* test.sweep();
    expect(yield* resumed(runId, ACCEPTED_STEP)).toMatch(refusal);
    const next = yield* test.asked();
    yield* cancelRun.run(test.deps, { runId: next.runId });
    expect(yield* resumed(next.runId)).toMatch(refusal);
    expect([test.runRow(runId).status, test.runRow(next.runId).status]).toEqual(["passed", "cancelled"]);
    expect(test.arms()).toHaveLength(2);
  }));

  // @spec INV-GEPA-009
  it.live("does not ask by itself about the same runs again, whatever became of the last proposal", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, everyRuns: 2, maxPerDay: 100 });
    const twoGood = (n: number) => Effect.gen(function* () {
      yield* test.article(`g${n}a`, 95);
      yield* test.article(`g${n}b`, 95);
      yield* test.sweepNow();
    });
    yield* test.article("bad", 40);
    yield* twoGood(0);
    yield* test.cancelLast();
    for (const n of [1, 2, 3]) yield* twoGood(n);
    expect(test.proposals()).toBe(1);
    const skipped = test.events("gepa_proposal_skipped");
    expect(skipped).toHaveLength(3);
    expect(skipped[0]?.["payload_json"]).toContain("nothing new to learn from");
    // A person may ask all the same.
    yield* test.asked({}, new Date());
    yield* test.cancelLast();
    // What a person says now about an old run is new.
    yield* createAnnotation.run(test.deps, { runId: "g1a", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Dull" });
    yield* twoGood(4);
    expect(test.proposals()).toBe(3);
  }));

  // @spec INV-GEPA-009
  it.live("waits for as many new runs after a proposal too, and says that nobody asked for it", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, everyRuns: 2, maxPerDay: 100 });
    const after = (...runIds: ReadonlyArray<string>) => Effect.gen(function* () {
      for (const runId of runIds) yield* test.article(runId, 40);
      yield* test.sweepNow();
      return test.proposals();
    });
    expect(yield* after("r1", "r2")).toBe(1);
    expect(yield* getProposal.run(test.deps, { proposalId: test.lastProposal() })).toMatchObject({ triggeredBy: "system:gepa" });
    yield* test.cancelLast();
    expect(yield* after("r3")).toBe(1);
    expect(yield* after("r4")).toBe(2);
  }));

  // @spec INV-GEPA-009, INV-GEPA-019
  it.live("lets the agents take turns, and takes what one learnt from for new to the next", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, everyRuns: 1, maxPerDay: 100 }, { improve: { agents: ["writer", "critic"] } });
    const asked: Array<string> = [];
    // At the second it is the critic's turn, although the writer has something new to learn from as well.
    for (const [runId, score] of [["bad", 40], ["worse", 10], ["fine", 95]] as const) {
      yield* test.article(runId, score);
      yield* test.sweepNow();
      asked.push(test.inputOf(test.lastProposal()).payload.agent);
      yield* test.cancelLast();
    }
    expect([test.proposals(), asked]).toEqual([3, ["writer", "critic", "writer"]]);
  }));

  // @spec INV-GEPA-009
  it.live("takes what was learnt from one arm for no news of another", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, everyRuns: 1, maxPerDay: 100 });
    yield* test.article("bad", 40);
    test.addArm("other", "retired");
    yield* test.article("o1", 10, { armId: "other" });
    yield* test.asked({ parentArmId: "other" }, new Date());
    yield* test.cancelLast();
    yield* test.article("fine", 95);
    yield* test.sweepNow();
    expect(test.proposals()).toBe(2);
    expect(test.inputOf(test.lastProposal()).payload).toMatchObject({ parentArmId: "base", traces: [{ runId: "bad" }] });
  }));

  it.live("does not count a run again because it was annotated", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, everyRuns: 2 });
    for (const runId of ["a", "b"]) yield* test.article(runId, 95);
    yield* test.sweepNow();
    for (const runId of ["a", "b"]) yield* createAnnotation.run(test.deps, { runId, factoryId: "news", verdict: "bad", reviewer: "sam" });
    yield* test.sweep(new Date());
    expect(test.proposals()).toBe(0);
    expect(test.events("gepa_proposal_skipped")).toHaveLength(1);
  }));

  it.effect("writes nothing while its limits hold it back", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, everyRuns: 1, maxPerDay: 0 });
    yield* test.article("bad", 40);
    yield* test.sweep(new Date());
    expect(test.own()).toEqual({ factories: 0, queues: 0 });
    expect(test.events("gepa_proposal_skipped")).toEqual([]);
  }));

  it.effect("asks by itself after enough runs, not while one is under way or candidates wait for a decision", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, everyRuns: 2, maxPerDay: 9, maxOpenCandidates: 1 });
    const later = (seconds: number) => new Date(Date.now() + seconds * 1_000);
    yield* test.article("r1", 40);
    yield* test.sweep(later(0));
    expect(test.proposals()).toBe(0);
    yield* test.article("r2", 40);
    yield* test.sweep(later(0));
    yield* test.sweep(later(0));
    expect(test.proposals()).toBe(1);
    const runId = test.lastProposal();
    yield* test.answer(runId);
    yield* test.article("r3", 40);
    yield* test.article("r4", 40);
    yield* test.sweep(later(1));
    // The candidate is there, and nobody has decided on it.
    expect(test.arms()).toHaveLength(2);
    expect(test.proposals()).toBe(1);
    yield* setBanditArmStatus.run(test.deps, { armId: `arm_${runId}`, status: "retired" });
    yield* test.sweep(later(2));
    expect(test.proposals()).toBe(2);
  }));

  // Such a run ends with an event of its own, which was not in the list that proposals went by.
  // @spec INV-GEPA-009
  it.live("counts and learns from a run that a judge turned down before its worker went away for good", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, everyRuns: 3 });
    yield* test.push("lost", "news");
    const attempt = yield* test.take("lost");
    yield* attempt.startStep("draft");
    yield* attempt.finishStep("draft", ok({ value: "Text", thread: { instanceId: "claude", sessionId: "s", turn: 1 } }), { agents: [{ agent: "writer", instanceId: "claude" }] });
    yield* attempt.judge("check", 40);
    const retry = { ...defaultFactorifyConfig.retry, maxAttempts: 1 };
    // Its lease has run out by then.
    yield* test.deps.dispatch.reclaimStaleWorkers({ ttlSec: 3_600, retry, now: new Date(Date.now() + 600_000) });
    expect(test.runRow("lost")).toMatchObject({ status: "failed", rubric_score: 40 });
    expect(test.events("run_dead_lettered")).toMatchObject([{ run_id: "lost" }]);
    yield* test.article("good-1", 95);
    yield* test.article("good-2", 95);
    yield* test.sweepNow();
    expect({ proposals: test.proposals(), skipped: test.events("gepa_proposal_skipped") }).toEqual({ proposals: 1, skipped: [] });
  }));

  it.live("looks again only after as many new runs when there was nothing to learn from", () => Effect.gen(function* () {
    const test = yield* news({ enabled: true, everyRuns: 2 });
    yield* test.article("r1", 95);
    yield* test.article("r2", 95);
    for (let i = 0; i < 3; i += 1) yield* test.sweepNow();
    const skipped = test.events("gepa_proposal_skipped");
    expect(skipped).toMatchObject([{ factory_id: "news" }]);
    expect(skipped[0]?.["payload_json"]).toContain("nothing to learn from");
    expect(test.proposals()).toBe(0);
    yield* test.article("r3", 40);
    yield* test.sweep(new Date());
    expect(test.proposals()).toBe(0);
    yield* test.article("r4", 95);
    yield* test.sweep(new Date());
    expect(test.proposals()).toBe(1);
  }));
});

describe("from an accepted proposal to its arm", () => {
  // @spec INV-GEPA-002
  it.effect("keeps the agent's other settings, such as its model", () => Effect.gen(function* () {
    const test = yield* news();
    const writer = { model: "opus", reasoning: "high", instructions: "Be brief." };
    test.db.raw.prepare(`UPDATE bandit_arms SET config_json = ? WHERE id = 'base'`).run(JSON.stringify({ tone: "dry", agents: { writer } }));
    yield* test.article("bad", 40);
    const { runId } = yield* test.asked();
    yield* test.answer(runId);
    yield* test.sweep();
    const config = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))(test.arms()[1]?.["config_json"]);
    expect(config).toMatchObject({ tone: "dry", agents: { writer: { ...writer, instructions: "Write in Markdown. Lead with the point." } } });
  }));

  // @spec INV-GEPA-002, INV-GEPA-003
  it.effect("adds one candidate with the parent's settings and the new instructions, and touches no other arm", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.article("bad", 40);
    const [base] = test.arms();
    const { runId } = yield* test.asked();
    yield* test.answer(runId);
    expect(yield* test.refused()).toContain("under way already");
    yield* Effect.all([test.sweep(), test.sweep()], { concurrency: "unbounded" });
    yield* test.sweep();

    const [before, made, ...more] = test.arms();
    expect(before).toEqual(base);
    expect(more).toEqual([]);
    expect(made).toMatchObject({ id: `arm_${runId}`, slug: `base-gepa-${runId.slice(-6)}`, status: "candidate", parent_arm_id: "base", optimizer: "gepa", trials: 0 });
    const json = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject));
    expect(yield* json(made?.["config_json"])).toMatchObject({
      tone: "dry",
      role: "gepa",
      createdBy: "gepa",
      agents: { critic: { reasoning: "low" }, writer: { instructions: "Write in Markdown. Lead with the point." } },
    });
    expect(yield* json(made?.["proposal_json"])).toEqual({ runId, agent: "writer", diagnosis: "The point comes late", before: "Write in Markdown." });
    expect(test.events("gepa_candidate_created")).toMatchObject([{ run_id: runId, factory_id: "news" }]);
    const listed = (yield* listBandits.run(test.deps, { factoryId: "news" })).arms.find(({ id }) => id === `arm_${runId}`);
    expect(listed?.proposal).toMatchObject({ diagnosis: "The point comes late", before: "Write in Markdown.", after: "Write in Markdown. Lead with the point." });

    // Until somebody makes it active, only a run that names it is given it.
    yield* test.push("next", "news");
    expect(test.db.raw.prepare(`SELECT arm_id FROM factory_runs WHERE id = 'next'`).get()).toMatchObject({ arm_id: "base" });
    yield* test.push("tried", "news", {}, `arm_${runId}`);
    const tried = test.db.raw.prepare(`SELECT arm_id, manifest_json FROM factory_runs WHERE id = 'tried'`).get();
    expect(tried).toMatchObject({ arm_id: `arm_${runId}` });
    expect(yield* json(tried?.["manifest_json"])).toMatchObject({ config: { agents: { writer: { instructions: "Write in Markdown. Lead with the point." } } } });
    yield* setBanditArmStatus.run(test.deps, { armId: "base", status: "retired" });
    yield* setBanditArmStatus.run(test.deps, { armId: `arm_${runId}`, status: "active" });
    yield* test.push("after", "news");
    expect(test.db.raw.prepare(`SELECT arm_id FROM factory_runs WHERE id = 'after'`).get()).toMatchObject({ arm_id: `arm_${runId}` });
  }));

  // @spec INV-GEPA-003
  it.effect("refuses once, and for good, an answer whose arm could not be used", () => Effect.gen(function* () {
    const lost = (lose: (test: Effect.Success<ReturnType<typeof news>>) => Effect.Effect<void>) => Effect.gen(function* () {
      const test = yield* news();
      yield* test.article("bad", 40);
      const { runId } = yield* test.asked();
      yield* test.answer(runId);
      yield* lose(test);
      yield* test.sweep();
      yield* test.sweep();
      expect(test.arms().filter((arm) => arm["optimizer"] === "gepa")).toEqual([]);
      const refusals = test.events("gepa_candidate_refused");
      expect(refusals).toHaveLength(1);
      return String(refusals[0]?.["payload_json"]);
    });
    expect(yield* lost((test) => Effect.sync(() => test.db.raw.exec(`DELETE FROM bandit_arms`)))).toContain("parent arm");
    expect(yield* lost((test) => Effect.sync(() => test.db.raw.exec(`DELETE FROM factories WHERE id = 'news'`)))).toContain("is gone");
    expect(yield* lost((test) => Effect.sync(() => test.db.raw.exec(`UPDATE factories SET improve_json = NULL WHERE id = 'news'`)))).toContain("no longer asks");
    expect(yield* lost((test) => Effect.asVoid(Effect.orDie(test.load({ agents: [{ name: "writer" }] }))))).toContain("critic");
  }));

  // @spec INV-WF-127
  it.effect("makes no arm that the factory's workflow cannot read, and asks for no proposal for one", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.article("bad", 40);
    const { runId } = yield* test.asked();
    yield* test.answer(runId);
    // The workflow has a new version by then, of which an arm has to set more.
    yield* test.load({ schemas: { settings: acceptedBy(Schema.Struct({ tone: Schema.String, words: Schema.Int })) } });
    yield* test.sweep();
    expect(test.arms()).toHaveLength(1);
    const why = `does not fit the settings of "news": Missing key at ["words"]`;
    expect(String(test.events("gepa_candidate_refused")[0]?.["payload_json"])).toContain(JSON.stringify(`Its parent, the arm "base", ${why}`));
    expect(yield* test.refused()).toBe(`The arm "base" ${why}. Retire it, and improve one that fits`);
    expect(test.proposals()).toBe(1);
  }));

  // @spec INV-GEPA-003
  it.effect("refuses it once when two control planes look at it at the same time", () => Effect.gen(function* () {
    const path = join(tempDir(), "control-plane.db");
    const a = yield* news({ enabled: true }, {}, path);
    const b = yield* news({ enabled: true }, {}, path);
    yield* a.article("bad", 40);
    yield* a.answer((yield* a.asked()).runId);
    a.db.raw.exec(`DELETE FROM bandit_arms`);
    yield* sweepProposals(heldUp(a.deps, b.sweep()), NOW);
    expect(a.events("gepa_candidate_refused")).toHaveLength(1);
    expect(a.arms()).toEqual([]);
  }));

  it.effect("adds nothing for a proposal that failed its check, and another may then be asked for", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.article("bad", 40);
    const { runId } = yield* test.asked();
    yield* test.register("gepa", { workflows: ["factorify-gepa@1"] });
    const attempt = yield* test.take(runId, "gepa");
    yield* attempt.finish(failed("proposal_refused"));
    yield* test.sweep();
    expect(test.arms()).toHaveLength(1);
    expect(yield* test.refused()).toMatch(/^asked/);
  }));
});

describe("the bandit list and the operator's request", () => {
  it.effect("shows the arms no other active arm beats, and answers a request with its run", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.article("bad", 40);
    const { arms, gepa } = yield* listBandits.run(test.deps, { factoryId: "news" });
    expect(arms).toMatchObject([{ id: "base", onFrontier: true, proposal_json: null }]);
    expect(gepa).toEqual({ enabled: true, howToEnable: null, factories: [{ factoryId: "news", agents: ["writer"], proposal: null }] });
    const made = yield* createProposal.run(test.deps, { factoryId: "news" });
    expect(made).toMatchObject({ ok: true, agent: "writer", status: "queued" });
    expect(made.runId).toMatch(/^run_gepa_/);
  }));

  it.effect("shows with a candidate what its agent is told now, which may have changed since the proposal was made", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.article("bad", 40);
    const { runId } = yield* test.asked();
    yield* test.answer(runId);
    yield* test.sweep();
    const shown = () => Effect.gen(function* () {
      const { arms } = yield* listBandits.run(test.deps, { factoryId: "news" });
      const { instructionsBefore, instructionsNow, instructionsAfter } = yield* getProposal.run(test.deps, { proposalId: runId });
      const { before, now, after } = must(arms.find(({ id }) => id === `arm_${runId}`)?.proposal, "the candidate of the proposal");
      expect([instructionsBefore, instructionsNow, instructionsAfter]).toEqual([before, now, after]);
      return { before, now };
    });
    const before = "Write in Markdown.";
    expect(yield* shown()).toEqual({ before, now: before });
    // Somebody adds a rule to the vertical and loads it again.
    yield* test.load({ agents: [{ name: "writer", instructions: "Write in Markdown. Never name a price." }, { name: "critic" }] });
    expect(yield* shown()).toEqual({ before, now: "Write in Markdown. Never name a price." });
    test.db.raw.prepare(`UPDATE bandit_arms SET config_json = '{"agents":{"writer":{"instructions":"Be brief."}}}' WHERE id = 'base'`).run();
    expect(yield* shown()).toEqual({ before, now: "Be brief." });
  }));

  it.effect("improves the best arm on the frontier, or the one that is asked for", () => Effect.gen(function* () {
    const test = yield* news();
    const add = test.db.raw.prepare(`INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, trials, successes, reward_sum, updated_at) VALUES (?, 'news', ?, ?, '{}', 10, ?, ?, 'then')`);
    add.run("best", "best", "active", 9, 9);
    add.run("poor", "poor", "active", 2, 2);
    add.run("old", "old", "retired", 10, 10);
    for (const armId of ["best", "poor"]) yield* test.article(`run-${armId}`, 10, { armId });
    const first = yield* test.asked();
    expect(first.parentArmId).toBe("best");
    yield* cancelRun.run(test.deps, { runId: first.runId });
    expect((yield* test.asked({ parentArmId: "poor" })).parentArmId).toBe("poor");
  }));
});

describe("proposals among everything else", () => {
  // @spec INV-GEPA-005
  it.effect("shows its factory, rubric and runs nowhere among those that people work with, only to whoever asks for them", () => Effect.gen(function* () {
    const test = yield* news();
    yield* test.article("bad", 40);
    yield* createAnnotation.run(test.deps, { runId: "bad", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Dull" });
    const seen = () => Effect.gen(function* () {
      const { factories, rubrics } = yield* listFactories.run(test.deps, {});
      const review = yield* test.deps.runList.page({ bucket: "human-approval", limit: 50 });
      const unjudged = yield* test.deps.runList.page({ bucket: "unjudged", limit: 50 });
      const toAnnotate = yield* test.deps.runList.page({ unannotatedOnly: true, limit: 50 });
      return {
        factories: factories.map(({ id }) => id),
        rubrics: rubrics.map(({ id }) => id),
        review: review.runs.map(({ id }) => id),
        unjudged: unjudged.runs.map(({ id }) => id),
        toAnnotate: toAnnotate.runs.map(({ id }) => id),
        analytics: yield* test.deps.runList.analytics(),
      };
    });
    const before = yield* seen();
    const { runId } = yield* test.asked();
    yield* test.answer(runId);
    yield* test.sweep();
    expect(yield* seen()).toEqual(before);
    expect((yield* test.deps.runList.page({ limit: 50 })).runs.map(({ id }) => id)).not.toContain(runId);
    expect((yield* test.deps.runList.page({ factoryId: PROPOSAL_FACTORY_ID, limit: 50 })).runs.map(({ id }) => id)).toEqual([runId]);
    expect((yield* getRun.run(test.deps, { runId })).run.id).toBe(runId);
  }));

  it.effect("adds what it needs to a database from before, and leaves its candidates as they are", () => Effect.gen(function* () {
    const test = yield* news();
    test.db.raw.exec(`ALTER TABLE bandit_arms DROP COLUMN proposal_json;
      INSERT INTO bandit_arms (id, factory_id, slug, status, parent_arm_id, optimizer, config_json, updated_at) VALUES ('old', 'news', 'old', 'candidate', 'base', 'gepa-manual', '{}', 'then')`);
    yield* runMigrations(test.db);
    yield* test.article("bad", 40);
    yield* test.answer((yield* test.asked()).runId);
    yield* test.sweep();
    const { arms } = yield* listBandits.run(test.deps, { factoryId: "news" });
    expect(arms).toHaveLength(3);
    expect(arms.find(({ id }) => id === "old")).toMatchObject({ proposal: null, status: "candidate" });
  }));
});
