import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { type AnnotationCreateInput, ControlPlaneError } from "../schemas";
import type { SqliteDb } from "./sqlite";

const decodeRunFactory = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Struct({ factory_id: Schema.String })));
const decodeActiveArms = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id: Schema.String, trials: Schema.Number, successes: Schema.Number, reward_sum: Schema.Number })),
);

export interface FactoryRow {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly output_type: string;
  readonly stages_json: string;
  readonly default_rubric_id: string;
  readonly approval_mode: string;
  readonly auto_approve_min_score: number | null;
  readonly plugin_id: string;
  readonly payload_schema_json?: string;
  /** The typed workflow its runs carry out; both null for a factory of stages. */
  readonly workflow_name: string | null;
  readonly workflow_version: number | null;
  readonly updated_at: string;
}

export interface RubricRow {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly pass_threshold: number;
  readonly criteria_json: string;
  readonly updated_at: string;
}

export interface BanditArmRow {
  readonly id: string;
  readonly factory_id: string;
  readonly slug: string;
  readonly status: string;
  readonly parent_arm_id: string | null;
  readonly optimizer: string | null;
  readonly config_json: string;
  readonly trials: number;
  readonly successes: number;
  readonly reward_sum: number;
  readonly total_cost_millicents: number;
  readonly updated_at: string;
}

export interface AnnotationRow {
  readonly id: string;
  readonly run_id: string;
  readonly factory_id: string;
  readonly verdict: string;
  readonly reviewer: string;
  readonly note: string | null;
  readonly tags_json: string;
  readonly criterion_overrides_json: string;
  readonly ai_passed: number | null;
  readonly created_at: string;
}

export interface SpendSummary {
  readonly dailyUtcMillicents: number;
  readonly totalMillicents: number;
  readonly byProvider: ReadonlyArray<{
    readonly provider_id: string;
    readonly cost_kind: string;
    readonly total_millicents: number;
  }>;
}

export const makeTelemetryRepo = (db: SqliteDb) => {
  const nowIso = () => new Date().toISOString();

  return {
    listFactories: () => db.all<FactoryRow>(`SELECT * FROM factories ORDER BY id`),

    getFactory: (id: string) => db.get<FactoryRow>(`SELECT * FROM factories WHERE id = ?`, [id]),

    listRubrics: () => db.all<RubricRow>(`SELECT * FROM rubrics ORDER BY id`),

    recordAnnotation: (input: AnnotationCreateInput) =>
      db.withImmediateTx(() => {
        // The verdict belongs to a real run and counts only toward that run's own factory.
        const run = decodeRunFactory(db.raw.prepare(`SELECT factory_id FROM factory_runs WHERE id = ?`).get(input.runId));
        if (!run) return { _tag: "RunNotFound" as const };
        if (run.factory_id !== input.factoryId) return { _tag: "FactoryMismatch" as const, runFactoryId: run.factory_id };
        const id = `ann_${randomUUID().slice(0, 12)}`;
        const ts = nowIso();
        db.raw
          .prepare(
            `INSERT INTO annotations (id, run_id, factory_id, verdict, reviewer, note, tags_json, criterion_overrides_json, ai_passed, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.runId,
            input.factoryId,
            input.verdict,
            input.reviewer,
            input.note ?? null,
            JSON.stringify(input.tags ?? []),
            input.criterionOverridesJson ?? "{}",
            input.aiPassed === undefined ? null : input.aiPassed ? 1 : 0,
            ts,
          );
        db.raw
          .prepare(`UPDATE factory_runs SET human_verdict = ?, updated_at = ? WHERE id = ?`)
          .run(input.verdict, ts, input.runId);
        return { _tag: "Recorded" as const, id, createdAt: ts };
      }).pipe(
        Effect.flatMap((out) =>
          out._tag === "Recorded"
            ? Effect.succeed({ id: out.id, createdAt: out.createdAt })
            : Effect.fail(
                out._tag === "RunNotFound"
                  ? new ControlPlaneError({ code: "not_found", message: `Run ${input.runId} not found` })
                  : new ControlPlaneError({
                      code: "bad_request",
                      message: `Run ${input.runId} belongs to factory ${out.runFactoryId}, not ${input.factoryId}`,
                    }),
              ),
        ),
      ),

    listAnnotations: (factoryId?: string) =>
      factoryId
        ? db.all<AnnotationRow>(
            `SELECT * FROM annotations WHERE factory_id = ? ORDER BY created_at DESC LIMIT 300`,
            [factoryId],
          )
        : db.all<AnnotationRow>(`SELECT * FROM annotations ORDER BY created_at DESC LIMIT 300`),

    listBanditArms: (factoryId?: string) =>
      factoryId
        ? db.all<BanditArmRow>(
            `SELECT * FROM bandit_arms WHERE factory_id = ? ORDER BY reward_sum DESC`,
            [factoryId],
          )
        : db.all<BanditArmRow>(`SELECT * FROM bandit_arms ORDER BY factory_id, reward_sum DESC`),

    createBanditArm: (params: {
      readonly factoryId: string;
      readonly slug: string;
      readonly status: "active" | "candidate";
      readonly parentArmId?: string;
      readonly optimizer?: string;
      readonly configJson: string;
    }) => {
      const id = `arm_${randomUUID().slice(0, 12)}`;
      const ts = nowIso();
      return db
        .run(
          `INSERT INTO bandit_arms (id, factory_id, slug, status, parent_arm_id, optimizer, config_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            params.factoryId,
            params.slug,
            params.status,
            params.parentArmId ?? null,
            params.optimizer ?? "operator",
            params.configJson,
            ts,
          ],
        )
        .pipe(
          Effect.flatMap(() => db.get<BanditArmRow>(`SELECT * FROM bandit_arms WHERE id = ?`, [id])),
        );
    },

    createCandidateArm: (params: {
      readonly factoryId: string;
      readonly slug: string;
      readonly parentArmId?: string;
      readonly optimizer: string;
      readonly configJson: string;
    }) => {
      const id = `arm_${randomUUID().slice(0, 12)}`;
      return db
        .run(
          `INSERT INTO bandit_arms (id, factory_id, slug, status, parent_arm_id, optimizer, config_json, updated_at)
           VALUES (?, ?, ?, 'candidate', ?, ?, ?, ?)`,
          [
            id,
            params.factoryId,
            params.slug,
            params.parentArmId ?? null,
            params.optimizer,
            params.configJson,
            nowIso(),
          ],
        )
        .pipe(Effect.map(() => ({ id, status: "candidate" as const })));
    },

    updateBanditArmStatus: (armId: string, status: "active" | "candidate" | "retired") =>
      db.run(`UPDATE bandit_arms SET status = ?, updated_at = ? WHERE id = ?`, [status, nowIso(), armId]),

    applyBanditDriftDecay: (params: { readonly factoryId?: string; readonly decayFactor: number }) =>
      db.withImmediateTx(() => {
        const ts = nowIso();
        const factor = Number.isFinite(params.decayFactor) ? Math.max(0.5, Math.min(1, params.decayFactor)) : 0.95;
        const rows = decodeActiveArms(
          params.factoryId
            ? db.raw
                .prepare(`SELECT id, trials, successes, reward_sum FROM bandit_arms WHERE status = 'active' AND factory_id = ?`)
                .all(params.factoryId)
            : db.raw.prepare(`SELECT id, trials, successes, reward_sum FROM bandit_arms WHERE status = 'active'`).all(),
        );
        const upd = db.raw.prepare(
          `UPDATE bandit_arms SET trials = ?, successes = ?, reward_sum = ?, updated_at = ? WHERE id = ?`,
        );
        let updatedArms = 0;
        for (const r of rows) {
          // Rounding alone left an arm with 10 or fewer trials unchanged at 0.95, so below a factor
          // of 1 every arm with trials loses at least one.
          const rounded = Math.round(r.trials * factor);
          const nextTrials = Math.max(0, factor < 1 && r.trials > 0 ? Math.min(rounded, r.trials - 1) : rounded);
          // Scale reward_sum & successes by actual integer trial ratio so mean stays invariant and reward_sum <= trials
          const ratio = r.trials > 0 ? nextTrials / r.trials : 0;
          const nextSuccesses = Math.min(nextTrials, Math.max(0, Math.round(r.successes * ratio)));
          const nextRewardSum = Math.min(nextTrials, Math.max(0, Math.round(r.reward_sum * ratio * 10000) / 10000));
          upd.run(nextTrials, nextSuccesses, nextRewardSum, ts, r.id);
          updatedArms += 1;
        }
        return { updatedArms, decayFactor: factor };
      }),

    recordSpend: (params: {
      readonly runId?: string;
      readonly queueId?: string;
      readonly factoryId?: string;
      readonly providerId: string;
      readonly costKind: "billed" | "subscription-equivalent";
      readonly millicents: number;
      readonly unitsJson?: string;
    }) =>
      db.run(
        `INSERT INTO spend_entries (id, run_id, queue_id, factory_id, provider_id, cost_kind, millicents, units_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `spd_${randomUUID().slice(0, 12)}`,
          params.runId ?? null,
          params.queueId ?? null,
          params.factoryId ?? null,
          params.providerId,
          params.costKind,
          params.millicents,
          params.unitsJson ?? "{}",
          nowIso(),
        ],
      ),

    getSpendSummary: (): Effect.Effect<SpendSummary, ControlPlaneError> =>
      Effect.gen(function* () {
        const dayPrefix = nowIso().slice(0, 10);
        const daily = yield* db.get<{ readonly total: number | null }>(
          `SELECT SUM(millicents) as total FROM spend_entries WHERE cost_kind = 'billed' AND created_at >= ?`,
          [`${dayPrefix}T00:00:00.000Z`],
        );
        const total = yield* db.get<{ readonly total: number | null }>(
          `SELECT SUM(millicents) as total FROM spend_entries WHERE cost_kind = 'billed'`,
        );
        const byProvider = yield* db.all<{
          readonly provider_id: string;
          readonly cost_kind: string;
          readonly total_millicents: number;
        }>(
          `SELECT provider_id, cost_kind, SUM(millicents) as total_millicents FROM spend_entries GROUP BY provider_id, cost_kind ORDER BY total_millicents DESC`,
        );
        return {
          dailyUtcMillicents: Number(daily?.total ?? 0),
          totalMillicents: Number(total?.total ?? 0),
          byProvider,
        };
      }),
  };
};

export type TelemetryRepo = ReturnType<typeof makeTelemetryRepo>;
