/** Queueing topics: a run for each one that its factory has not had, in any case or spacing. */
import { Effect, Option } from "effect";
import { resolveRunArm } from "@domains/bandit-arms";
import { hashRunConfig } from "@domains/factories";
import { computeTopicHash, factoryRefusal, insertQueuedRootRun, topicFinder, topicTitle } from "@domains/factory-runs";
import { ensureIntakeQueue } from "@domains/queues";
import { type ControlPlaneError, decodeJson, newId, refuse } from "@factorify/runtime";
import type { SqliteDb } from "./db/sqlite";
import { MAX_BATCH_ITEMS, type TopicProposalInput } from "./schemas";

interface TopicsProposed {
  readonly accepted: ReadonlyArray<{ readonly runId: string; readonly title: string; readonly topicHash: string }>;
  readonly rejected: ReadonlyArray<{
    readonly title: string;
    readonly reason: "duplicate_existing" | "duplicate_in_batch";
    readonly existingRunId?: string;
  }>;
}

export const proposeUniqueTopics = (
  db: SqliteDb,
  queueId: string,
  { factoryId, armId: armRef = "auto", topics }: TopicProposalInput,
): Effect.Effect<TopicsProposed, ControlPlaneError> =>
  Effect.gen(function* () {
    if (topics.length > MAX_BATCH_ITEMS) return yield* refuse("bad_request", `Topic proposal exceeds maximum of ${MAX_BATCH_ITEMS} items per request`);
    const proposed = yield* db.withImmediateTx((): TopicsProposed | string => {
      const refusal = factoryRefusal(db.orm, factoryId);
      if (refusal !== undefined) return refusal;
      const createdAt = new Date().toISOString();
      ensureIntakeQueue(db.orm, { id: queueId, updatedAt: createdAt });
      const existingRunOf = topicFinder(db.orm, factoryId);
      const accepted: Array<TopicsProposed["accepted"][number]> = [];
      const rejected: Array<TopicsProposed["rejected"][number]> = [];
      /** The hashes and titles of the topics that this proposal has queued. */
      const inBatch = new Set<string>();
      for (const { title, payloadJson } of topics) {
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
        inBatch.add(topicHash).add(comparedTitle);
        const runId = newId("run");
        const { armId, config } = resolveRunArm(db.orm, factoryId, armRef);
        const runConfig = { factoryId, armId, topicHash, title };
        // Text that is not JSON is kept as it is; JSON that is not an object or a list says nothing a run can use.
        const parsed = Option.getOrElse(decodeJson(payloadJson), () => ({ raw: payloadJson }));
        const payload = typeof parsed === "object" && parsed !== null ? parsed : {};
        insertQueuedRootRun(db.orm, {
          id: runId,
          factoryId,
          queueId,
          armId,
          title,
          inputSha256: topicHash,
          priority: "normal",
          manifestJson: JSON.stringify({ runId, factoryId, armId, topicHash, runConfig, runConfigSha256: hashRunConfig(runConfig), config, payload }),
          createdAt,
        });
        accepted.push({ runId, title, topicHash });
      }
      return { accepted, rejected };
    });
    return typeof proposed === "string" ? yield* refuse("bad_request", proposed) : proposed;
  });
