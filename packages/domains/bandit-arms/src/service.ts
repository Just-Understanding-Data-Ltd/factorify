import { Context, Effect, Layer, Schema } from "effect";
import { and, eq } from "drizzle-orm";
import {
  Database,
  attempt,
  authDatabaseProvider,
  failure,
  required,
} from "@tx-agent-kit/runtime";
import { Filter, type ListQueryInput } from "@tx-agent-kit/query";
import {
  defineTableListQuery,
  runListQuery,
} from "@tx-agent-kit/query/drizzle";
import { bandit_arms } from "./schema";
import {
  CreateBanditArms,
  BanditArmsListQuery,
  UpdateBanditArms,
  type BanditArmsRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _bandit_armsDtoParity: CheckDtoParity<
  BanditArmsRecord,
  typeof bandit_arms.$inferSelect
> = [true, true];
void _bandit_armsDtoParity;

const BanditArmsTableQuery = defineTableListQuery(bandit_arms, {
  name: BanditArmsListQuery.name,
  id: bandit_arms.id,
  defaultSort: BanditArmsListQuery.defaultSort,
  sortable: {
    createdAt: bandit_arms.createdAt,
    id: bandit_arms.id,
  },
  filters: {
    factoryId: { column: bandit_arms.factoryId, filter: Filter.text() },
    slug: { column: bandit_arms.slug, filter: Filter.text() },
    name: { column: bandit_arms.name, filter: Filter.text() },
    status: { column: bandit_arms.status, filter: Filter.text() },
    armVectorJson: { column: bandit_arms.armVectorJson, filter: Filter.text() },
    trials: { column: bandit_arms.trials, filter: Filter.number() },
    successes: { column: bandit_arms.successes, filter: Filter.number() },
    rewardSumMilli: { column: bandit_arms.rewardSumMilli, filter: Filter.number() },
    rewardSqSumMilli: { column: bandit_arms.rewardSqSumMilli, filter: Filter.number() },
    totalCostMillicents: { column: bandit_arms.totalCostMillicents, filter: Filter.number() },
    externalMetricsJson: { column: bandit_arms.externalMetricsJson, filter: Filter.text() },
  },
});

export class BanditArmsService extends Context.Service<BanditArmsService>()(
  "@tx-agent-kit/bandit-arms/service/BanditArmsService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof BanditArmsListQuery> = {},
        ) =>
          runListQuery(db, bandit_arms, BanditArmsTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(bandit_arms.tenantId, tenantId)],
            dialect: authDatabaseProvider,
          }).pipe(
            Effect.mapError((err) =>
              err._tag === "QueryError"
                ? failure("invalid", err.message)
                : failure("unavailable", err.message),
            ),
          ),
        get: (resourceId: string) =>
          attempt(() =>
            db
              .select()
              .from(bandit_arms)
              .where(
                and(
                  eq(bandit_arms.tenantId, tenantId),
                  eq(bandit_arms.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "BanditArms not found."),
            ),
          ),
        create: (input: typeof CreateBanditArms.Type) =>
          attempt(() =>
            db
              .insert(bandit_arms)
              .values({
                id: crypto.randomUUID(),
                tenantId,
                createdAt: Date.now(),
                ...input,
              })
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(
                rows[0],
                "BanditArms was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateBanditArms.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateBanditArms)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(bandit_arms)
                .set(patch)
                .where(
                  and(
                    eq(bandit_arms.tenantId, tenantId),
                    eq(bandit_arms.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "BanditArms not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(bandit_arms)
              .where(
                and(
                  eq(bandit_arms.tenantId, tenantId),
                  eq(bandit_arms.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "BanditArms not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
