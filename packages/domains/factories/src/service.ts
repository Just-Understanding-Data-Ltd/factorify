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
import { factories } from "./schema";
import {
  CreateFactories,
  FactoriesListQuery,
  UpdateFactories,
  type FactoriesRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _factoriesDtoParity: CheckDtoParity<
  FactoriesRecord,
  typeof factories.$inferSelect
> = [true, true];
void _factoriesDtoParity;

const FactoriesTableQuery = defineTableListQuery(factories, {
  name: FactoriesListQuery.name,
  id: factories.id,
  defaultSort: FactoriesListQuery.defaultSort,
  sortable: {
    createdAt: factories.createdAt,
    id: factories.id,
  },
  filters: {
    slug: { column: factories.slug, filter: Filter.text() },
    name: { column: factories.name, filter: Filter.text() },
    version: { column: factories.version, filter: Filter.text() },
    outputType: { column: factories.outputType, filter: Filter.text() },
    status: { column: factories.status, filter: Filter.text() },
    stagesJson: { column: factories.stagesJson, filter: Filter.text() },
    armSpaceJson: { column: factories.armSpaceJson, filter: Filter.text() },
    banditPolicyJson: { column: factories.banditPolicyJson, filter: Filter.text() },
    defaultRubricIdsJson: { column: factories.defaultRubricIdsJson, filter: Filter.text() },
  },
});

export class FactoriesService extends Context.Service<FactoriesService>()(
  "@tx-agent-kit/factories/service/FactoriesService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof FactoriesListQuery> = {},
        ) =>
          runListQuery(db, factories, FactoriesTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(factories.tenantId, tenantId)],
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
              .from(factories)
              .where(
                and(
                  eq(factories.tenantId, tenantId),
                  eq(factories.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Factories not found."),
            ),
          ),
        create: (input: typeof CreateFactories.Type) =>
          attempt(() =>
            db
              .insert(factories)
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
                "Factories was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateFactories.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateFactories)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(factories)
                .set(patch)
                .where(
                  and(
                    eq(factories.tenantId, tenantId),
                    eq(factories.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "Factories not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(factories)
              .where(
                and(
                  eq(factories.tenantId, tenantId),
                  eq(factories.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Factories not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
