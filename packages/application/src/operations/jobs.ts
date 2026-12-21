import { DomainEvent, Outbox } from "@tx-agent-kit/outbox";
import { attempt } from "@tx-agent-kit/runtime";
import { Effect, Schema } from "effect";
import { inTenant, withTenantLayer } from "../context";
import { op } from "../operation";
import { Ok, Tenant } from "./shared";

export const jobsOperations = [
  op(
    "drainJobs",
    "jobs drain",
    "POST",
    "/api/organizations/:tenantId/jobs/drain",
    Tenant,
    Ok,
    (c, i) =>
      withTenantLayer(c.env, i.tenantId, Outbox.Live, (placement) =>
        Effect.gen(function* () {
          const outbox = yield* Outbox;
          const rows = yield* outbox.pending(Number.MAX_SAFE_INTEGER, 100);
          // Exclude native.* events (matching apps/worker) so drainJobs never hijacks Temporal deliveries.
          for (const event of rows) {
            if (event.type.startsWith("native.")) continue;
            yield* attempt(() =>
              c.env.JOBS.send({
                tenantId: i.tenantId,
                eventId: event.id,
                databaseId: placement.databaseId,
              }),
            );
          }
          return { ok: true };
        }),
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: false,
        idempotent: false,
      },
      admin: true,
    },
  ),
  op(
    "listJobs",
    "jobs list",
    "GET",
    "/api/organizations/:tenantId/jobs",
    Tenant,
    Schema.Array(DomainEvent),
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        Outbox.use((s) => s.listEvents(100)),
        Outbox.Live,
      ),
    {
      effects: {
        readOnly: true,
        billable: false,
        destructive: false,
        idempotent: true,
      },
      admin: true,
    },
  ),
];
