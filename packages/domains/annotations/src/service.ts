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
import { annotations } from "./schema";
import {
  CreateAnnotations,
  AnnotationsListQuery,
  UpdateAnnotations,
  type AnnotationsRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _annotationsDtoParity: CheckDtoParity<
  AnnotationsRecord,
  typeof annotations.$inferSelect
> = [true, true];
void _annotationsDtoParity;

const AnnotationsTableQuery = defineTableListQuery(annotations, {
  name: AnnotationsListQuery.name,
  id: annotations.id,
  defaultSort: AnnotationsListQuery.defaultSort,
  sortable: {
    createdAt: annotations.createdAt,
    id: annotations.id,
  },
  filters: {
    runId: { column: annotations.runId, filter: Filter.text() },
    rubricId: { column: annotations.rubricId, filter: Filter.text() },
    artifactSha256: { column: annotations.artifactSha256, filter: Filter.text() },
    verdict: { column: annotations.verdict, filter: Filter.text() },
    annotatorEmail: { column: annotations.annotatorEmail, filter: Filter.text() },
    criteriaOverridesJson: { column: annotations.criteriaOverridesJson, filter: Filter.text() },
    notes: { column: annotations.notes, filter: Filter.text() },
    timestampSec: { column: annotations.timestampSec, filter: Filter.number() },
  },
});

export class AnnotationsService extends Context.Service<AnnotationsService>()(
  "@tx-agent-kit/annotations/service/AnnotationsService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof AnnotationsListQuery> = {},
        ) =>
          runListQuery(db, annotations, AnnotationsTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(annotations.tenantId, tenantId)],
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
              .from(annotations)
              .where(
                and(
                  eq(annotations.tenantId, tenantId),
                  eq(annotations.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Annotations not found."),
            ),
          ),
        create: (input: typeof CreateAnnotations.Type) =>
          attempt(() =>
            db
              .insert(annotations)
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
                "Annotations was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateAnnotations.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateAnnotations)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(annotations)
                .set(patch)
                .where(
                  and(
                    eq(annotations.tenantId, tenantId),
                    eq(annotations.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "Annotations not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(annotations)
              .where(
                and(
                  eq(annotations.tenantId, tenantId),
                  eq(annotations.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Annotations not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
