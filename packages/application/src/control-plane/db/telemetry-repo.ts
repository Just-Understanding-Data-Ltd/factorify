import { Effect, Schema } from "effect";
import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer";
import { newId } from "@factorify/runtime";
import type { ControlPlaneError } from "../schemas";
import { BanditArmRow, FactoryRow, RubricRow } from "./rows";
import type { SqliteDb } from "./sqlite";

const decodeActiveArms = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id: Schema.String, trials: Schema.Number, successes: Schema.Number, reward_sum: Schema.Number })),
);

const Total = Schema.Struct({ total: Schema.NullOr(Schema.Number) });
const ProviderSpend = Schema.Struct({ provider_id: Schema.String, cost_kind: Schema.String, total_millicents: Schema.Number });

interface SpendSummary {
  readonly dailyUtcMillicents: number;
  readonly totalMillicents: number;
  readonly byProvider: ReadonlyArray<typeof ProviderSpend.Type>;
}

export const makeTelemetryRepo = (db: SqliteDb) => {
  const nowIso = () => new Date().toISOString();

  return {
    /** The factories people work with: not the built-in one that carries out GEPA proposals. */
    listFactories: () => db.all(FactoryRow, `SELECT * FROM factories WHERE id <> ? ORDER BY id`, [PROPOSAL_FACTORY_ID]),

    getFactory: (id: string) => db.get(FactoryRow, `SELECT * FROM factories WHERE id = ?`, [id]),

    listRubrics: () => db.all(RubricRow, `SELECT * FROM rubrics ORDER BY id`),

    listBanditArms: (factoryId?: string) =>
      factoryId
        ? db.all(
            BanditArmRow,
            `SELECT * FROM bandit_arms WHERE factory_id = ? ORDER BY reward_sum DESC`,
            [factoryId],
          )
        : db.all(BanditArmRow, `SELECT * FROM bandit_arms ORDER BY factory_id, reward_sum DESC`),

    createBanditArm: (params: {
      readonly factoryId: string;
      readonly slug: string;
      readonly status: "active" | "candidate";
      readonly parentArmId?: string;
      readonly optimizer?: string;
      readonly configJson: string;
    }) => {
      const id = newId("arm");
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
          Effect.flatMap(() => db.get(BanditArmRow, `SELECT * FROM bandit_arms WHERE id = ?`, [id])),
        );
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

    getSpendSummary: (): Effect.Effect<SpendSummary, ControlPlaneError> =>
      Effect.gen(function* () {
        const dayPrefix = nowIso().slice(0, 10);
        const daily = yield* db.get(
          Total,
          `SELECT SUM(millicents) as total FROM spend_entries WHERE cost_kind = 'billed' AND created_at >= ?`,
          [`${dayPrefix}T00:00:00.000Z`],
        );
        const total = yield* db.get(
          Total,
          `SELECT SUM(millicents) as total FROM spend_entries WHERE cost_kind = 'billed'`,
        );
        const byProvider = yield* db.all(
          ProviderSpend,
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
