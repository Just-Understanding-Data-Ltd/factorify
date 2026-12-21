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
import { hosts } from "./schema";
import {
  CreateHosts,
  HostsListQuery,
  UpdateHosts,
  type HostsRecord,
} from "./api";

type CheckDtoParity<Dto, Row extends Dto> = [
  keyof Row extends keyof Dto ? true : never,
  keyof Dto extends keyof Row ? true : never,
];
const _hostsDtoParity: CheckDtoParity<
  HostsRecord,
  typeof hosts.$inferSelect
> = [true, true];
void _hostsDtoParity;

const HostsTableQuery = defineTableListQuery(hosts, {
  name: HostsListQuery.name,
  id: hosts.id,
  defaultSort: HostsListQuery.defaultSort,
  sortable: {
    createdAt: hosts.createdAt,
    id: hosts.id,
  },
  filters: {
    slug: { column: hosts.slug, filter: Filter.text() },
    name: { column: hosts.name, filter: Filter.text() },
    sshTarget: { column: hosts.sshTarget, filter: Filter.text() },
    status: { column: hosts.status, filter: Filter.text() },
    capabilitiesJson: { column: hosts.capabilitiesJson, filter: Filter.text() },
    gpuCores: { column: hosts.gpuCores, filter: Filter.number() },
    ramGb: { column: hosts.ramGb, filter: Filter.number() },
    diskFreeGb: { column: hosts.diskFreeGb, filter: Filter.number() },
    maxHeavySlots: { column: hosts.maxHeavySlots, filter: Filter.number() },
    maxRenderSlots: { column: hosts.maxRenderSlots, filter: Filter.number() },
    currentCwnd: { column: hosts.currentCwnd, filter: Filter.number() },
    lastHeartbeatAt: { column: hosts.lastHeartbeatAt, filter: Filter.text() },
  },
});

export class HostsService extends Context.Service<HostsService>()(
  "@tx-agent-kit/hosts/service/HostsService",
  {
    make: Effect.gen(function* () {
      const { tenantId, tenantClient: db } = yield* Database;
      return {
        list: (
          input: ListQueryInput<typeof HostsListQuery> = {},
        ) =>
          runListQuery(db, hosts, HostsTableQuery, input, {
            scopeKey: `tenant:${tenantId}`,
            where: [eq(hosts.tenantId, tenantId)],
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
              .from(hosts)
              .where(
                and(
                  eq(hosts.tenantId, tenantId),
                  eq(hosts.id, resourceId),
                ),
              )
              .limit(1),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Hosts not found."),
            ),
          ),
        create: (input: typeof CreateHosts.Type) =>
          attempt(() =>
            db
              .insert(hosts)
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
                "Hosts was not created.",
              ),
            ),
          ),
        update: (
          resourceId: string,
          input: typeof UpdateHosts.Type,
        ) =>
          Effect.gen(function* () {
            const patch = yield* Schema.decodeUnknownEffect(UpdateHosts)(
              input,
            ).pipe(
              Effect.mapError((error) => failure("invalid", error.message)),
            );
            const [row] = yield* attempt(() =>
              db
                .update(hosts)
                .set(patch)
                .where(
                  and(
                    eq(hosts.tenantId, tenantId),
                    eq(hosts.id, resourceId),
                  ),
                )
                .returning(),
            );
            return yield* required(
              row,
              "Hosts not found.",
            );
          }),
        remove: (resourceId: string) =>
          attempt(() =>
            db
              .delete(hosts)
              .where(
                and(
                  eq(hosts.tenantId, tenantId),
                  eq(hosts.id, resourceId),
                ),
              )
              .returning(),
          ).pipe(
            Effect.flatMap((rows) =>
              required(rows[0], "Hosts not found."),
            ),
          ),
      };
    }),
  },
) {
  static readonly Live = Layer.effect(this, this.make);
}
