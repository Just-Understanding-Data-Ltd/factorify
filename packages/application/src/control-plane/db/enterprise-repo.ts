import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { resolveRunArm } from "@tx-agent-kit/bandit-arms";
import { hashRunConfig } from "@tx-agent-kit/factories";
import { computeTopicHash, insertQueuedRootRun, RUN_HAS_PENDING_APPROVAL_SQL, RUN_PASS_THRESHOLD_SQL } from "@tx-agent-kit/factory-runs";
import { ControlPlaneError, type TopicProposalInput } from "../schemas";
import type { RunRow } from "./execution-repo";
import type { SqliteDb } from "./sqlite";

export interface AuditLogRow {
  readonly id: string;
  readonly actor: string;
  readonly action: string;
  readonly resource_type: string;
  readonly resource_id: string;
  readonly detail_json: string;
  readonly created_at: string;
}

export const encodeKeysetCursor = (createdAt: string, id: string): string =>
  Buffer.from(JSON.stringify({ c: createdAt, i: id }), "utf8").toString("base64url");

export const decodeKeysetCursor = (
  cursor: string,
): { readonly createdAt: string; readonly id: string } | null => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      readonly c?: string;
      readonly i?: string;
    };
    return typeof parsed.c === "string" && typeof parsed.i === "string"
      ? { createdAt: parsed.c, id: parsed.i }
      : null;
  } catch {
    return null;
  }
};

/** The review queue's buckets, each as the SQL its list filters by and its count sums. */
const BUCKET_SQL: ReadonlyMap<string, string> = new Map([
  ["human-approval", `(status = 'waiting-human-review' OR (status = 'passed' AND human_verdict IS NULL) OR ${RUN_HAS_PENDING_APPROVAL_SQL})`],
  ["in-flight", "status = 'running'"],
  ["queued", "status IN ('queued', 'sleeping')"],
  // Paused, or ended without passing.
  ["paused", "status IN ('paused', 'failed', 'rejected', 'cancelled', 'terminated', 'timed_out')"],
  ["passed", "status = 'passed'"],
]);

export const makeEnterpriseRepo = (db: SqliteDb) => {
  const nowIso = () => new Date().toISOString();

  return {
    listRunsKeyset: (params: {
      readonly factoryId?: string;
      readonly status?: string;
      readonly bucket?: string;
      readonly stage?: string;
      readonly parentRunId?: string;
      readonly rootsOnly?: boolean;
      readonly unannotatedOnly?: boolean;
      readonly onlyDisagreements?: boolean;
      readonly search?: string;
      readonly cursor?: string;
      readonly limit?: number;
    }): Effect.Effect<
      {
        readonly runs: ReadonlyArray<RunRow>;
        readonly nextCursor: string | null;
        readonly hasMore: boolean;
        readonly totalCount: number;
      },
      ControlPlaneError
    > =>
      Effect.gen(function* () {
        const limit = Math.max(1, Math.min(200, params.limit ?? 25));
        const baseClauses: Array<string> = [];
        const baseParams: Array<string | number> = [];

        if (params.factoryId) {
          baseClauses.push("factory_id = ?");
          baseParams.push(params.factoryId);
        }
        if (params.status) {
          baseClauses.push("status = ?");
          baseParams.push(params.status);
        }
        if (params.bucket && params.bucket !== "all") {
          const predicate = BUCKET_SQL.get(params.bucket);
          if (predicate === undefined) {
            return yield* new ControlPlaneError({
              code: "bad_request",
              message: `Unknown queue bucket "${params.bucket}" (allowed: all, ${[...BUCKET_SQL.keys()].join(", ")})`,
            });
          }
          baseClauses.push(predicate);
        }
        if (params.stage) {
          baseClauses.push("current_stage = ?");
          baseParams.push(params.stage);
        }
        if (params.parentRunId) {
          baseClauses.push("parent_run_id = ?");
          baseParams.push(params.parentRunId);
        } else if (params.rootsOnly) {
          baseClauses.push("parent_run_id IS NULL");
        }
        if (params.unannotatedOnly) {
          baseClauses.push("human_verdict IS NULL");
        }
        if (params.onlyDisagreements) {
          baseClauses.push(
            `((human_verdict = 'bad' AND rubric_score >= ${RUN_PASS_THRESHOLD_SQL}) OR (human_verdict = 'good' AND rubric_score < ${RUN_PASS_THRESHOLD_SQL}))`,
          );
        }
        if (params.search && params.search.trim().length > 0) {
          const escaped = params.search.trim().replace(/[\\%_]/g, "\\$&");
          const like = `%${escaped}%`;
          baseClauses.push("(title LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\' OR current_stage LIKE ? ESCAPE '\\')");
          baseParams.push(like, like, like);
        }

        const countWhere = baseClauses.length > 0 ? `WHERE ${baseClauses.join(" AND ")}` : "";
        const countRow = yield* db.get<{ readonly cnt: number }>(
          `SELECT COUNT(*) as cnt FROM factory_runs ${countWhere}`,
          baseParams,
        );

        const pageClauses = [...baseClauses];
        const pageParams = [...baseParams];
        if (params.cursor) {
          const decoded = decodeKeysetCursor(params.cursor);
          if (!decoded) {
            return yield* new ControlPlaneError({
              code: "bad_request",
              message: "Invalid keyset cursor on /v1/runs",
            });
          }
          pageClauses.push("(created_at, id) < (?, ?)");
          pageParams.push(decoded.createdAt, decoded.id);
        }
        const pageWhere = pageClauses.length > 0 ? `WHERE ${pageClauses.join(" AND ")}` : "";
        pageParams.push(limit + 1);

        const rows = yield* db.all<RunRow>(
          `SELECT factory_runs.*, (SELECT COUNT(*) FROM factory_runs c WHERE c.parent_run_id = factory_runs.id) AS child_count FROM factory_runs ${pageWhere} ORDER BY created_at DESC, id DESC LIMIT ?`,
          pageParams,
        );
        const hasMore = rows.length > limit;
        const runs = hasMore ? rows.slice(0, limit) : rows;
        const last = runs.at(-1);
        return {
          runs,
          nextCursor: hasMore && last ? encodeKeysetCursor(last.created_at, last.id) : null,
          hasMore,
          totalCount: Number(countRow?.cnt ?? 0),
        };
      }),

    recordAudit: (params: {
      readonly actor: string;
      readonly action: string;
      readonly resourceType: string;
      readonly resourceId: string;
      readonly detail?: object;
    }) =>
      db.run(
        `INSERT INTO audit_log (id, actor, action, resource_type, resource_id, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          `aud_${randomUUID().slice(0, 12)}`,
          params.actor,
          params.action,
          params.resourceType,
          params.resourceId,
          JSON.stringify(params.detail ?? {}),
          nowIso(),
        ],
      ),

    listAuditKeyset: (params: { readonly cursor?: string; readonly limit?: number }) =>
      Effect.gen(function* () {
        const limit = Math.max(1, Math.min(200, params.limit ?? 30));
        let decoded: { readonly createdAt: string; readonly id: string } | null = null;
        if (params.cursor) {
          decoded = decodeKeysetCursor(params.cursor);
          if (!decoded) {
            return yield* new ControlPlaneError({
              code: "bad_request",
              message: "Invalid keyset cursor on /v1/audit",
            });
          }
        }
        const rows = decoded
          ? yield* db.all<AuditLogRow>(
              `SELECT * FROM audit_log
               WHERE (created_at, id) < (?, ?)
               ORDER BY created_at DESC, id DESC LIMIT ?`,
              [decoded.createdAt, decoded.id, limit + 1],
            )
          : yield* db.all<AuditLogRow>(
              `SELECT * FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ?`,
              [limit + 1],
            );
        const hasMore = rows.length > limit;
        const items = hasMore ? rows.slice(0, limit) : rows;
        const last = items.at(-1);
        return {
          items,
          hasMore,
          nextCursor: hasMore && last ? encodeKeysetCursor(last.created_at, last.id) : null,
        };
      }),

    proposeUniqueTopics: (queueId: string, input: TopicProposalInput) =>
      Effect.gen(function* () {
        if (input.topics.length > 500) {
          return yield* new ControlPlaneError({
            code: "bad_request",
            message: "Topic proposal exceeds maximum of 500 items per request",
          });
        }
        return yield* db.withImmediateTx(() => {
          const ts = nowIso();
          const findByHash = db.raw.prepare(
            `SELECT id FROM factory_runs WHERE factory_id = ? AND input_sha256 = ? LIMIT 1`,
          );
          const findByTitle = db.raw.prepare(
            `SELECT id FROM factory_runs WHERE factory_id = ? AND LOWER(TRIM(title)) = ? LIMIT 1`,
          );

          db.raw
            .prepare(
              `INSERT INTO queues (id, kind, status, min_concurrency, max_concurrency, cwnd, ssthresh, updated_at)
               VALUES (?, 'intake', 'active', 1, 4, 1, 4, ?) ON CONFLICT(id) DO NOTHING`,
            )
            .run(queueId, ts);
          const accepted: Array<{ readonly runId: string; readonly title: string; readonly topicHash: string }> = [];
          const rejected: Array<{
            readonly title: string;
            readonly reason: "duplicate_existing" | "duplicate_in_batch";
            readonly existingRunId?: string;
          }> = [];

          const batchHashes = new Set<string>();
          for (const topic of input.topics) {
            const topicHash = computeTopicHash(input.factoryId, topic.title, topic.payloadJson);
            const normTitle = topic.title.trim().toLowerCase();
            if (batchHashes.has(topicHash) || batchHashes.has(normTitle)) {
              rejected.push({ title: topic.title, reason: "duplicate_in_batch" });
              continue;
            }
            const existingRow =
              (findByHash.get(input.factoryId, topicHash) as { readonly id: string } | undefined) ??
              (findByTitle.get(input.factoryId, normTitle) as { readonly id: string } | undefined);
            if (existingRow) {
              rejected.push({ title: topic.title, reason: "duplicate_existing", existingRunId: existingRow.id });
              continue;
            }
          batchHashes.add(topicHash);
          batchHashes.add(normTitle);
          const runId = `run_${randomUUID().slice(0, 12)}`;
          const { armId, config } = resolveRunArm(db.orm, input.factoryId, input.armId ?? "default");
          const runConfig = { factoryId: input.factoryId, armId, topicHash, title: topic.title };
          const runConfigSha256 = hashRunConfig(runConfig);
          let parsedPayload: object = {};
          try {
            const p = JSON.parse(topic.payloadJson) as object | null;
            if (p && typeof p === "object") parsedPayload = p;
          } catch {
            parsedPayload = { raw: topic.payloadJson };
          }
          const manifestJson = JSON.stringify({
            runId,
            factoryId: input.factoryId,
            armId,
            topicHash,
            runConfig,
            runConfigSha256,
            config,
            payload: parsedPayload,
          });
          insertQueuedRootRun(db.orm, {
            id: runId,
            factoryId: input.factoryId,
            queueId,
            armId,
            title: topic.title,
            inputSha256: topicHash,
            priority: "normal",
            manifestJson,
            createdAt: ts,
          });
          accepted.push({ runId, title: topic.title, topicHash });
          }

          return { queueId, accepted, rejected };
        });
      }),

    getDashboardAnalytics: () =>
      Effect.gen(function* () {
        const statusCounts = yield* db.all<{ readonly status: string; readonly cnt: number }>(
          `SELECT status, COUNT(*) as cnt FROM factory_runs GROUP BY status`,
        );
        const stageCounts = yield* db.all<{ readonly current_stage: string; readonly cnt: number }>(
          `SELECT current_stage, COUNT(*) as cnt FROM factory_runs GROUP BY current_stage ORDER BY cnt DESC`,
        );
        const scoreBuckets = yield* db.all<{ readonly bucket: string; readonly cnt: number }>(
          `SELECT
             CASE
               WHEN rubric_score >= 90 THEN '90-100'
               WHEN rubric_score >= 80 THEN '80-89'
               WHEN rubric_score >= 70 THEN '70-79'
               ELSE '<70'
             END as bucket,
             COUNT(*) as cnt
           FROM factory_runs
           WHERE rubric_score IS NOT NULL
           GROUP BY bucket
           ORDER BY bucket DESC`,
        );
        const hourlyThroughput = yield* db.all<{
          readonly hour: string;
          readonly passed: number;
          readonly failed: number;
          readonly total: number;
        }>(
          `SELECT
             substr(created_at, 1, 13) || ':00' as hour,
             SUM(CASE WHEN status = 'passed' THEN 1 ELSE 0 END) as passed,
             SUM(CASE WHEN status IN ('failed', 'rejected') THEN 1 ELSE 0 END) as failed,
             COUNT(*) as total
           FROM factory_runs
           GROUP BY hour
           ORDER BY hour DESC
           LIMIT 24`,
        );
        const bucketRow = yield* db.get<Record<string, number | null>>(
          `SELECT ${[...BUCKET_SQL].map(([bucket, predicate]) => `SUM(CASE WHEN ${predicate} THEN 1 ELSE 0 END) AS "${bucket}"`).join(", ")},
             COUNT(*) AS "all"
           FROM factory_runs`,
        );
        return {
          statusCounts,
          stageCounts,
          bucketCounts: Object.fromEntries([...BUCKET_SQL.keys(), "all"].map((bucket) => [bucket, Number(bucketRow?.[bucket] ?? 0)])),
          scoreBuckets,
          hourlyThroughput: [...hourlyThroughput].reverse(),
        };
      }),
  };
};

export type EnterpriseRepo = ReturnType<typeof makeEnterpriseRepo>;
