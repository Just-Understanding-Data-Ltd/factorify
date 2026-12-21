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
import { queues } from "./schema";
import {
  CreateQueues,
  QueuesListQuery,
  UpdateQueues,
  type QueuesRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _queuesDtoParity: CheckDtoParity<
  QueuesRecord,
  typeof queues.$inferSelect
> = [true, true];
void _queuesDtoParity;

const QueuesTableQuery = defineTableListQuery(queues, {
  name: QueuesListQuery.name,
  id: queues.id,
  defaultSort: QueuesListQuery.defaultSort,
  sortable: {
    createdAt: queues.createdAt,
    id: queues.id,
  },
  filters: {
    slug: { column: queues.slug, filter: Filter.text() },
    name: { column: queues.name, filter: Filter.text() },
    kind: { column: queues.kind, filter: Filter.text() },
    status: { column: queues.status, filter: Filter.text() },
    priorityPolicy: { column: queues.priorityPolicy, filter: Filter.text() },
    minConcurrency: { column: queues.minConcurrency, filter: Filter.number() },
    maxConcurrency: { column: queues.maxConcurrency, filter: Filter.number() },
    currentCwnd: { column: queues.currentCwnd, filter: Filter.number() },
    ssthresh: { column: queues.ssthresh, filter: Filter.number() },
    rttMinMs: { column: queues.rttMinMs, filter: Filter.number() },
    rttEwmaMs: { column: queues.rttEwmaMs, filter: Filter.number() },
    lastSignal: { column: queues.lastSignal, filter: Filter.text() },
    configJson: { column: queues.configJson, filter: Filter.text() },
  },
});

export class QueuesService extends Context.Service<QueuesService>()(
  "@tx-agent-kit/queues/service/QueuesService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof QueuesListQuery> = {},
        ) =>
          runListQuery(db, queues, QueuesTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(queues.tenantId, tenantId)],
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
              .from(queues)
              .where(
                and(
                  eq(queues.tenantId, tenantId),
                  eq(queues.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Queues not found."),
            ),
          ),
        create: (input: typeof CreateQueues.Type) =>
          attempt(() =>
            db
              .insert(queues)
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
                "Queues was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateQueues.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateQueues)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(queues)
                .set(patch)
                .where(
                  and(
                    eq(queues.tenantId, tenantId),
                    eq(queues.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "Queues not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(queues)
              .where(
                and(
                  eq(queues.tenantId, tenantId),
                  eq(queues.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Queues not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
