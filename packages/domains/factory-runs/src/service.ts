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
import { factory_runs } from "./schema";
import {
  CreateFactoryRuns,
  FactoryRunsListQuery,
  UpdateFactoryRuns,
  type FactoryRunsRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _factory_runsDtoParity: CheckDtoParity<
  FactoryRunsRecord,
  typeof factory_runs.$inferSelect
> = [true, true];
void _factory_runsDtoParity;

const FactoryRunsTableQuery = defineTableListQuery(factory_runs, {
  name: FactoryRunsListQuery.name,
  id: factory_runs.id,
  defaultSort: FactoryRunsListQuery.defaultSort,
  sortable: {
    createdAt: factory_runs.createdAt,
    id: factory_runs.id,
  },
  filters: {
    slug: { column: factory_runs.slug, filter: Filter.text() },
    factoryId: { column: factory_runs.factoryId, filter: Filter.text() },
    queueId: { column: factory_runs.queueId, filter: Filter.text() },
    armId: { column: factory_runs.armId, filter: Filter.text() },
    status: { column: factory_runs.status, filter: Filter.text() },
    currentStage: { column: factory_runs.currentStage, filter: Filter.text() },
    outputType: { column: factory_runs.outputType, filter: Filter.text() },
    artifactUri: { column: factory_runs.artifactUri, filter: Filter.text() },
    artifactSha256: { column: factory_runs.artifactSha256, filter: Filter.text() },
    manifestJson: { column: factory_runs.manifestJson, filter: Filter.text() },
    stageStateJson: { column: factory_runs.stageStateJson, filter: Filter.text() },
    score0to100: { column: factory_runs.score0to100, filter: Filter.number() },
    costMillicents: { column: factory_runs.costMillicents, filter: Filter.number() },
    durationMs: { column: factory_runs.durationMs, filter: Filter.number() },
    errorMessage: { column: factory_runs.errorMessage, filter: Filter.text() },
  },
});

export class FactoryRunsService extends Context.Service<FactoryRunsService>()(
  "@tx-agent-kit/factory-runs/service/FactoryRunsService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof FactoryRunsListQuery> = {},
        ) =>
          runListQuery(db, factory_runs, FactoryRunsTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(factory_runs.tenantId, tenantId)],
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
              .from(factory_runs)
              .where(
                and(
                  eq(factory_runs.tenantId, tenantId),
                  eq(factory_runs.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "FactoryRuns not found."),
            ),
          ),
        create: (input: typeof CreateFactoryRuns.Type) =>
          attempt(() =>
            db
              .insert(factory_runs)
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
                "FactoryRuns was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateFactoryRuns.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateFactoryRuns)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(factory_runs)
                .set(patch)
                .where(
                  and(
                    eq(factory_runs.tenantId, tenantId),
                    eq(factory_runs.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "FactoryRuns not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(factory_runs)
              .where(
                and(
                  eq(factory_runs.tenantId, tenantId),
                  eq(factory_runs.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "FactoryRuns not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
