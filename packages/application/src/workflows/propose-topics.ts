/** Queueing topics: a run for each one that its factory has not had, in any case or spacing. */
import { Effect, Option, type Schema } from "effect";
import { pacingOf } from "@factorify/config";
import { currentPacing, runArms } from "@domains/bandit-arms";
import { hashRunConfig } from "@domains/factories";
import { computeTopicHash, factoryRefusal, inputMisfit, insertQueuedRootRun, topicFinder, topicTitle, workspaceStartRefusal } from "@domains/factory-runs";
import { ensureIntakeQueue } from "@domains/queues";
import { type ControlPlaneError, decodeJson, inTransaction, newId, refuse } from "@factorify/runtime";
import { MAX_BATCH_ITEMS, type TopicProposalInput } from "../platform/schemas";
import type { ControlPlaneDeps } from "../platform/use-case";

interface TopicsProposed {
  readonly accepted: ReadonlyArray<{ readonly runId: string; readonly title: string; readonly topicHash: string }>;
  readonly rejected: ReadonlyArray<{
    readonly title: string;
    readonly reason: "duplicate_existing" | "duplicate_in_batch";
    readonly existingRunId?: string;
  }>;
}

/** The input that a topic gives its run. Text that is not JSON is kept as it is; JSON that is not an object or a list says nothing a run can use. */
const inputOf = (payloadJson: string): Schema.Json => {
  const parsed = Option.getOrElse(decodeJson(payloadJson), () => ({ raw: payloadJson }));
  return typeof parsed === "object" && parsed !== null ? parsed : {};
};

export const proposeUniqueTopics = (
  { db, configStore }: Pick<ControlPlaneDeps, "db" | "configStore">,
  queueId: string,
  { factoryId, armId: armRef = "auto", workspaceId, topics }: TopicProposalInput,
): Effect.Effect<TopicsProposed, ControlPlaneError> =>
  Effect.gen(function* () {
    if (topics.length > MAX_BATCH_ITEMS) return yield* refuse("bad_request", `Topic proposal exceeds maximum of ${MAX_BATCH_ITEMS} items per request`);
    return yield* inTransaction(db.orm, (tx): TopicsProposed | ControlPlaneError => {
      const refusal = factoryRefusal(tx, factoryId);
      if (refusal !== undefined) return refuse("bad_request", refusal);
      // Only among the runs of the same workspace: the same topic for another is other work.
      const existingRunOf = topicFinder(tx, factoryId, workspaceId ?? null);
      const misfit = inputMisfit(tx, factoryId);
      const fresh: Array<{ readonly title: string; readonly topicHash: string; readonly payload: Schema.Json }> = [];
      const rejected: Array<TopicsProposed["rejected"][number]> = [];
      /** The hashes and titles of the topics that this proposal queues. */
      const inBatch = new Set<string>();
      for (const [index, { title, payloadJson }] of topics.entries()) {
        const topicHash = computeTopicHash(factoryId, title, payloadJson);
        const comparedTitle = topicTitle(title);
        if (inBatch.has(topicHash) || inBatch.has(comparedTitle)) {
          rejected.push({ title, reason: "duplicate_in_batch" });
          continue;
        }
        const existingRunId = existingRunOf({ topicHash, title });
        if (existingRunId !== undefined) {
          rejected.push({ title, reason: "duplicate_existing", existingRunId });
          continue;
        }
        const payload = inputOf(payloadJson);
        const wrong = misfit(payload);
        if (wrong !== undefined) return refuse("bad_request", `Topic ${index + 1} ("${title}") ${wrong}. Nothing in this proposal was queued`);
        inBatch.add(topicHash).add(comparedTitle);
        fresh.push({ title, topicHash, payload });
      }

      // Only here, because a refusal that is returned keeps what was written before it.
      const createdAt = new Date().toISOString();
      // A workspace that has spent its month starts nothing (INV-DISPATCH-120). A proposal of nothing new is still answered.
      const overBudget = fresh.length > 0 ? workspaceStartRefusal(tx, workspaceId, createdAt) : undefined;
      if (overBudget !== undefined) return overBudget;
      ensureIntakeQueue(tx, { id: queueId, updatedAt: createdAt });
      const nextArm = runArms(tx, factoryId, armRef, currentPacing(tx, pacingOf(configStore.getConfig())));
      const accepted = fresh.map(({ title, topicHash, payload }) => {
        const runId = newId("run");
        const { armId, config, why } = nextArm();
        const runConfig = { factoryId, armId, topicHash, title };
        insertQueuedRootRun(tx, {
          id: runId,
          factoryId,
          queueId,
          armId,
          title,
          inputSha256: topicHash,
          priority: "normal",
          manifestJson: JSON.stringify({ runId, factoryId, armId, ...why, topicHash, runConfig, runConfigSha256: hashRunConfig(runConfig), config, payload }),
          workspaceId,
          createdAt,
        });
        return { runId, title, topicHash };
      });
      return { accepted, rejected };
    });
  });
