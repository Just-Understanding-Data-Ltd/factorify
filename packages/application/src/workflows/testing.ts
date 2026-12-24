/** A factory whose agent GEPA may improve, for tests of proposals on a real control plane. */
import { defaultFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { ACCEPTED_STEP, PROPOSAL_FACTORY_ID, ProposalInput } from "@factorify/optimizer";
import type { VerticalFactorySpec } from "@factorify/sdk/factory-settings";
import { passes } from "@factorify/sdk/protocol";
import { run } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { recordRunMetric } from "../features/run-telemetry/use-cases";
import { cancelRun } from "../features/runs/run-control";
import { requestProposal, sweepProposals } from "./gepa";
import { registerVerticalPlugin } from "./plugins";
import { factory, failed, ok, openWorkflowTest } from "./run-workflow/testing";

/** When the tests ask and sweep, unless they say otherwise. */
export const NOW = new Date();

export const agents = [{ name: "writer", instructions: "Write in Markdown." }, { name: "critic" }];

/** What the writer's step ends with, and who is noted as asked in it. */
export const draftOf = (value: string) => ok({ value, thread: { instanceId: "claude", sessionId: "s", turn: 1 } });
const WRITTEN = { agents: [{ agent: "writer", instanceId: "claude" }] };

interface Article {
  readonly text?: string;
  readonly evidence?: string;
  readonly blockers?: number;
  /** It fails with this after the draft, and nothing judges it. */
  readonly error?: string;
  readonly factoryId?: string;
  readonly armId?: string;
}

const decodeInput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ payload: ProposalInput, runConfigSha256: Schema.String })));

/** The factory `news`, whose writer may be improved, with one active arm. */
const openNews = (gepa: Partial<FactorifyConfig["gepa"]>, over: Partial<VerticalFactorySpec>, dbPath?: string) =>
  Effect.gen(function* () {
    const test = yield* openWorkflowTest({
      ...defaultFactorifyConfig,
      gepa: { ...defaultFactorifyConfig.gepa, ...gepa },
      alerts: { ...defaultFactorifyConfig.alerts, andonConsecutiveFailures: 100 },
    }, dbPath);
    const { raw } = test.db;
    const loaded = (more: Partial<VerticalFactorySpec>) =>
      registerVerticalPlugin(test.db, {
        id: "news",
        name: "News",
        version: "1",
        rubrics: [{ id: "news-rubric", name: "R", version: "1", passThreshold: 80, criteriaJson: JSON.stringify([{ id: "clear", label: "Clear to read", weight: 1, hardBlocker: false }]) }],
        factories: [factory("news", { defaultRubricId: "news-rubric", approvalMode: "auto_approve", agents, improve: { agents: ["writer"], keep: ["Name every source"] }, ...more })],
        arms: [{ id: "base", factoryId: "news", slug: "base", status: "active", configJson: '{"tone":"dry","agents":{"critic":{"reasoning":"low"}}}' }],
      });
    yield* loaded(over);
    const load = (more = over) => run(loaded(more));

    /** A run in which the writer answers with a text and a judge gives its verdict. */
    const article = (runId: string, score: number, { text = `Text of ${runId}`, evidence = `Evidence of ${runId}`, blockers = 0, error, factoryId = "news", armId }: Article = {}) =>
      run(
        Effect.gen(function* () {
          yield* test.push(runId, factoryId, {}, armId);
          const attempt = yield* test.take(runId);
          yield* attempt.startStep("draft");
          yield* attempt.finishStep("draft", draftOf(text), WRITTEN);
          if (error !== undefined) {
            yield* attempt.startStep("shoot");
            yield* attempt.finishStep("shoot", failed(error));
            return yield* Effect.asVoid(attempt.finish(failed(error)));
          }
          const passed = passes({ score, blockers }, 80);
          const criteria = [
            { id: "clear", score, passed, evidence },
            { id: "short", score: 100, passed: true, evidence: "It is short" },
          ];
          yield* attempt.startStep("check", "eval");
          yield* attempt.finishStep("check", ok({ score, blockers, note: "A note", passed, criteria }), { kind: "eval", score, blockers });
          yield* attempt.finish();
        }),
      );

    /** A run in which these happen in turn: the writer's draft, a person's approval, and a judge's score. */
    const reviewed = (runId: string, events: ReadonlyArray<"draft" | "approve" | number>) =>
      run(
        Effect.gen(function* () {
          yield* test.push(runId, "news");
          let attempt = yield* test.take(runId);
          for (const event of events) {
            if (event === "draft") {
              yield* attempt.startStep("draft");
              yield* attempt.finishStep("draft", draftOf(runId), WRITTEN);
            } else if (event === "approve") {
              yield* attempt.ask({ kind: "review", name: "approve" });
              yield* attempt.waitFor("approve");
              yield* test.decide(runId, "approve", "approved");
              attempt = yield* test.take(runId);
            } else yield* attempt.judge("check", event);
          }
          yield* attempt.finish();
        }),
      );

    const request = (target: { readonly parentArmId?: string; readonly agent?: string } = {}, now = NOW) =>
      requestProposal(test.deps, { factoryId: "news", actor: "operator", now, ...target });
    type Asking = Parameters<typeof request>;
    const asked = (...asking: Asking) => run(request(...asking));
    /** Why there is no proposal. */
    const refused = (...asking: Asking) => run(Effect.match(request(...asking), { onFailure: ({ message }) => message, onSuccess: ({ runId }) => `asked: ${runId}` }));
    /** Carry a proposal out, with this answer. */
    const answer = (runId: string, instructions = "Write in Markdown. Lead with the point.") =>
      run(
        Effect.gen(function* () {
          yield* test.register("gepa", { workflows: ["factorify-gepa@1"] });
          const attempt = yield* test.take(runId, "gepa");
          const proposal = { diagnosis: "The point comes late", instructions };
          yield* attempt.step(ACCEPTED_STEP, proposal);
          expect(yield* attempt.finish(ok(proposal))).toBe("passed");
        }),
      );
    const sweep = (now = NOW) => run(sweepProposals(test.deps, now));
    const pause = Effect.sleep(3);
    /** Sweep now, later than all before it and earlier than all that follows. */
    const sweepNow = () => run(pause.pipe(Effect.andThen(Effect.suspend(() => sweepProposals(test.deps, new Date()))), Effect.andThen(pause)));
    /** Record what was measured of a run. */
    const measure = (runId: string, metricKey: string, value: number, more: { readonly observedAt?: string; readonly lagHours?: number } = {}) =>
      run(recordRunMetric.run(test.deps, { runId, metricKey, value, unit: "percent", source: "api", ...more }));
    /** The newest proposal, by the id of its run. */
    const lastProposal = () => String(raw.prepare(`SELECT id FROM factory_runs WHERE factory_id = ? ORDER BY rowid DESC`).get(PROPOSAL_FACTORY_ID)?.["id"]);
    /** Cancel it, earlier than all that follows. */
    const cancelLast = () => run(cancelRun.run(test.deps, { runId: lastProposal() }).pipe(Effect.andThen(pause)));

    const inputOf = (runId: string) => decodeInput(test.runRow(runId).manifest_json);
    /** One more arm, whose settings are empty. */
    const addArm = (id: string, status = "active") =>
      raw.prepare(`INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, trials, successes, reward_sum, updated_at) VALUES (?1, 'news', ?1, ?2, '{}', 0, 0, 0, 'then')`).run(id, status);
    const arms = () => raw.prepare(`SELECT * FROM bandit_arms WHERE factory_id = 'news' ORDER BY rowid`).all();
    const proposals = () => Number(raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs WHERE factory_id = ?`).get(PROPOSAL_FACTORY_ID)?.["n"]);
    /** How many factories and queues GEPA has made for itself. */
    const own = () => raw.prepare(`SELECT (SELECT COUNT(*) FROM factories WHERE id = ?1) AS factories, (SELECT COUNT(*) FROM queues WHERE id = ?1) AS queues`).get(PROPOSAL_FACTORY_ID);
    const events = (type: string) => raw.prepare(`SELECT run_id, factory_id, payload_json FROM factory_events WHERE event_type = ? ORDER BY rowid`).all(type);
    return { ...test, load, article, reviewed, asked, refused, answer, sweep, sweepNow, measure, lastProposal, cancelLast, inputOf, addArm, arms, proposals, own, events };
  });

export const news = (gepa: Partial<FactorifyConfig["gepa"]> = { enabled: true }, over: Partial<VerticalFactorySpec> = {}, dbPath?: string) => run(openNews(gepa, over, dbPath));
