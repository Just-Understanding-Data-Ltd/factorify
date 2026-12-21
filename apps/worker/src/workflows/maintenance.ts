import {
  enqueuePendingEvents,
  expiredReservations,
  pruneTransientRecords,
  releaseExpiredReservation,
  sendPendingEmails,
  sweepAutomations,
  sweepCampaigns,
  sweepRecharge,
} from "@tx-agent-kit/application";
import {
  failure,
  shardBindings,
  type EdgeEnv,
  type PlatformEnv,
} from "@tx-agent-kit/runtime";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { Effect } from "effect";
import { runStep } from "./step";

export class MaintenanceWorkflow extends WorkflowEntrypoint<
  PlatformEnv,
  { databaseId: string }
> {
  async run(event: WorkflowEvent<{ databaseId: string }>, step: WorkflowStep) {
    const databaseId = event.payload.databaseId;
    const shardStep = <A extends Rpc.Serializable<A>, E>(
      name: string,
      action: (
        database: EdgeEnv["SHARD_0"],
        env: EdgeEnv,
      ) => Effect.Effect<A, E>,
    ): Promise<A> =>
      runStep<A, E | import("@tx-agent-kit/runtime").DomainError>(
        step,
        this.env,
        name,
        (env) => {
          const database = shardBindings(env)[databaseId];
          if (!database) {
            return Effect.fail(failure("invalid", "Unknown shard"));
          }
          return action(database, env);
        },
        { nonRetryableCodes: ["invalid"] },
      );

    await shardStep("sweep-outbox", (database, env) =>
      enqueuePendingEvents(database, env, databaseId),
    );
    const expired = await shardStep("find-expired-reservations", (database) =>
      expiredReservations(database),
    );
    for (const row of expired) {
      await shardStep(`release-${row.tenant_id}-${row.id}`, (database, env) =>
        releaseExpiredReservation(database, env, row),
      );
    }
    if (this.env.ENABLED_MODULES?.split(",").includes("campaigns")) {
      await shardStep("drip-sweep", (database) => sweepCampaigns(database));
    }
    await shardStep("automations", (database, env) =>
      sweepAutomations(database, env),
    );
    await shardStep("recharge", (database, env) =>
      sweepRecharge(database, env, undefined, databaseId),
    );
    await shardStep("send-email", (database, env) =>
      sendPendingEmails(database, env),
    );
    await shardStep("prune-transient-records", (database) =>
      pruneTransientRecords(database),
    );
    return { released: expired.length };
  }
}
