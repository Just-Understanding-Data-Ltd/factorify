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
import { rubrics } from "./schema";
import {
  CreateRubrics,
  RubricsListQuery,
  UpdateRubrics,
  type RubricsRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _rubricsDtoParity: CheckDtoParity<
  RubricsRecord,
  typeof rubrics.$inferSelect
> = [true, true];
void _rubricsDtoParity;

const RubricsTableQuery = defineTableListQuery(rubrics, {
  name: RubricsListQuery.name,
  id: rubrics.id,
  defaultSort: RubricsListQuery.defaultSort,
  sortable: {
    createdAt: rubrics.createdAt,
    id: rubrics.id,
  },
  filters: {
    slug: { column: rubrics.slug, filter: Filter.text() },
    name: { column: rubrics.name, filter: Filter.text() },
    version: { column: rubrics.version, filter: Filter.text() },
    sha256: { column: rubrics.sha256, filter: Filter.text() },
    appliesToOutputTypesJson: { column: rubrics.appliesToOutputTypesJson, filter: Filter.text() },
    passThreshold: { column: rubrics.passThreshold, filter: Filter.number() },
    samples: { column: rubrics.samples, filter: Filter.number() },
    criteriaJson: { column: rubrics.criteriaJson, filter: Filter.text() },
  },
});

export class RubricsService extends Context.Service<RubricsService>()(
  "@tx-agent-kit/rubrics/service/RubricsService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof RubricsListQuery> = {},
        ) =>
          runListQuery(db, rubrics, RubricsTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(rubrics.tenantId, tenantId)],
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
              .from(rubrics)
              .where(
                and(
                  eq(rubrics.tenantId, tenantId),
                  eq(rubrics.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Rubrics not found."),
            ),
          ),
        create: (input: typeof CreateRubrics.Type) =>
          attempt(() =>
            db
              .insert(rubrics)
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
                "Rubrics was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateRubrics.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateRubrics)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(rubrics)
                .set(patch)
                .where(
                  and(
                    eq(rubrics.tenantId, tenantId),
                    eq(rubrics.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "Rubrics not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(rubrics)
              .where(
                and(
                  eq(rubrics.tenantId, tenantId),
                  eq(rubrics.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Rubrics not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
