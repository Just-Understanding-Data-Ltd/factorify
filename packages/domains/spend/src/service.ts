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
import { spend } from "./schema";
import {
  CreateSpend,
  SpendListQuery,
  UpdateSpend,
  type SpendRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _spendDtoParity: CheckDtoParity<
  SpendRecord,
  typeof spend.$inferSelect
> = [true, true];
void _spendDtoParity;

const SpendTableQuery = defineTableListQuery(spend, {
  name: SpendListQuery.name,
  id: spend.id,
  defaultSort: SpendListQuery.defaultSort,
  sortable: {
    createdAt: spend.createdAt,
    id: spend.id,
  },
  filters: {
    runId: { column: spend.runId, filter: Filter.text() },
    queueId: { column: spend.queueId, filter: Filter.text() },
    factoryId: { column: spend.factoryId, filter: Filter.text() },
    stageId: { column: spend.stageId, filter: Filter.text() },
    armId: { column: spend.armId, filter: Filter.text() },
    providerId: { column: spend.providerId, filter: Filter.text() },
    costKind: { column: spend.costKind, filter: Filter.text() },
    model: { column: spend.model, filter: Filter.text() },
    units: { column: spend.units, filter: Filter.number() },
    unit: { column: spend.unit, filter: Filter.text() },
    costMillicents: { column: spend.costMillicents, filter: Filter.number() },
    cached: { column: spend.cached, filter: Filter.boolean() },
    note: { column: spend.note, filter: Filter.text() },
  },
});

export class SpendService extends Context.Service<SpendService>()(
  "@tx-agent-kit/spend/service/SpendService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof SpendListQuery> = {},
        ) =>
          runListQuery(db, spend, SpendTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(spend.tenantId, tenantId)],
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
              .from(spend)
              .where(
                and(
                  eq(spend.tenantId, tenantId),
                  eq(spend.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Spend not found."),
            ),
          ),
        create: (input: typeof CreateSpend.Type) =>
          attempt(() =>
            db
              .insert(spend)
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
                "Spend was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateSpend.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateSpend)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(spend)
                .set(patch)
                .where(
                  and(
                    eq(spend.tenantId, tenantId),
                    eq(spend.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "Spend not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(spend)
              .where(
                and(
                  eq(spend.tenantId, tenantId),
                  eq(spend.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Spend not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
