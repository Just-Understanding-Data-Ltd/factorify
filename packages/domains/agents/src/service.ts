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
import { agents } from "./schema";
import {
  CreateAgents,
  AgentsListQuery,
  UpdateAgents,
  type AgentsRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _agentsDtoParity: CheckDtoParity<
  AgentsRecord,
  typeof agents.$inferSelect
> = [true, true];
void _agentsDtoParity;

const AgentsTableQuery = defineTableListQuery(agents, {
  name: AgentsListQuery.name,
  id: agents.id,
  defaultSort: AgentsListQuery.defaultSort,
  sortable: {
    createdAt: agents.createdAt,
    id: agents.id,
  },
  filters: {
    slug: { column: agents.slug, filter: Filter.text() },
    name: { column: agents.name, filter: Filter.text() },
    protocol: { column: agents.protocol, filter: Filter.text() },
    accountEmail: { column: agents.accountEmail, filter: Filter.text() },
    hostSlug: { column: agents.hostSlug, filter: Filter.text() },
    defaultModel: { column: agents.defaultModel, filter: Filter.text() },
    fallbackSlugsJson: { column: agents.fallbackSlugsJson, filter: Filter.text() },
    status: { column: agents.status, filter: Filter.text() },
    fiveHourRemainingPct: { column: agents.fiveHourRemainingPct, filter: Filter.number() },
    weeklyRemainingPct: { column: agents.weeklyRemainingPct, filter: Filter.number() },
    reserveFloorPct: { column: agents.reserveFloorPct, filter: Filter.number() },
    resetsAt: { column: agents.resetsAt, filter: Filter.text() },
  },
});

export class AgentsService extends Context.Service<AgentsService>()(
  "@tx-agent-kit/agents/service/AgentsService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof AgentsListQuery> = {},
        ) =>
          runListQuery(db, agents, AgentsTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(agents.tenantId, tenantId)],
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
              .from(agents)
              .where(
                and(
                  eq(agents.tenantId, tenantId),
                  eq(agents.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Agents not found."),
            ),
          ),
        create: (input: typeof CreateAgents.Type) =>
          attempt(() =>
            db
              .insert(agents)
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
                "Agents was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateAgents.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateAgents)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(agents)
                .set(patch)
                .where(
                  and(
                    eq(agents.tenantId, tenantId),
                    eq(agents.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "Agents not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(agents)
              .where(
                and(
                  eq(agents.tenantId, tenantId),
                  eq(agents.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Agents not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
