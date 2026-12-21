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
import { eval_results } from "./schema";
import {
  CreateEvalResults,
  EvalResultsListQuery,
  UpdateEvalResults,
  type EvalResultsRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _eval_resultsDtoParity: CheckDtoParity<
  EvalResultsRecord,
  typeof eval_results.$inferSelect
> = [true, true];
void _eval_resultsDtoParity;

const EvalResultsTableQuery = defineTableListQuery(eval_results, {
  name: EvalResultsListQuery.name,
  id: eval_results.id,
  defaultSort: EvalResultsListQuery.defaultSort,
  sortable: {
    createdAt: eval_results.createdAt,
    id: eval_results.id,
  },
  filters: {
    runId: { column: eval_results.runId, filter: Filter.text() },
    rubricId: { column: eval_results.rubricId, filter: Filter.text() },
    rubricVersion: { column: eval_results.rubricVersion, filter: Filter.text() },
    stageId: { column: eval_results.stageId, filter: Filter.text() },
    artifactSha256: { column: eval_results.artifactSha256, filter: Filter.text() },
    judgeModel: { column: eval_results.judgeModel, filter: Filter.text() },
    overallScore: { column: eval_results.overallScore, filter: Filter.number() },
    passed: { column: eval_results.passed, filter: Filter.boolean() },
    blockerCount: { column: eval_results.blockerCount, filter: Filter.number() },
    criteriaScoresJson: { column: eval_results.criteriaScoresJson, filter: Filter.text() },
  },
});

export class EvalResultsService extends Context.Service<EvalResultsService>()(
  "@tx-agent-kit/eval-results/service/EvalResultsService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof EvalResultsListQuery> = {},
        ) =>
          runListQuery(db, eval_results, EvalResultsTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(eval_results.tenantId, tenantId)],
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
              .from(eval_results)
              .where(
                and(
                  eq(eval_results.tenantId, tenantId),
                  eq(eval_results.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "EvalResults not found."),
            ),
          ),
        create: (input: typeof CreateEvalResults.Type) =>
          attempt(() =>
            db
              .insert(eval_results)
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
                "EvalResults was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateEvalResults.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateEvalResults)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(eval_results)
                .set(patch)
                .where(
                  and(
                    eq(eval_results.tenantId, tenantId),
                    eq(eval_results.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "EvalResults not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(eval_results)
              .where(
                and(
                  eq(eval_results.tenantId, tenantId),
                  eq(eval_results.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "EvalResults not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
