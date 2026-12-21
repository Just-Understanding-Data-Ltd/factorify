/**
 * Run spans on the control-plane SQLite database: one W3C trace span per stage a worker completed,
 * all of a run's spans in one trace, exportable as OTLP JSON.
 */
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { Data, Effect } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { deriveW3cTraceId } from "./instrumentation";
import { runSpans } from "./schema.control-plane";

export type RunSpan = typeof runSpans.$inferSelect;

/** A completed stage to record as a span that ends now and lasted `durationMs`. */
export interface RunSpanInput {
  readonly runId: string;
  readonly stageId: string;
  readonly stageKind: string;
  readonly status: string;
  readonly parentSpanId?: string | undefined;
  readonly workerId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly durationMs: number;
  readonly costMillicents?: number | undefined;
  readonly metadata?: Readonly<Record<string, string | number>> | undefined;
}

export class RunSpanError extends Data.TaggedError("RunSpanError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

const newSpanId = (): string => randomUUID().replace(/-/g, "").slice(0, 16);

/** A run's spans as an OTLP JSON trace export. */
export const toOtlpExport = (runId: string, spans: ReadonlyArray<RunSpan>) => ({
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: "factorify-control-plane" } },
          { key: "factorify.run_id", value: { stringValue: runId } },
        ],
      },
      scopeSpans: [
        {
          scope: { name: "factorify.workflow", version: "1.0.0" },
          spans: spans.map((s) => ({
            traceId: s.trace_id,
            spanId: s.span_id,
            ...(s.parent_span_id ? { parentSpanId: s.parent_span_id } : {}),
            name: `${s.stage_id} (${s.stage_kind})`,
            startTimeUnixNano: String(BigInt(Date.parse(s.started_at) || 0) * 1_000_000n),
            endTimeUnixNano: String(BigInt(Date.parse(s.ended_at ?? s.started_at) || 0) * 1_000_000n),
            status: { code: s.status === "ok" || s.status === "passed" ? 1 : 2 },
            attributes: [
              { key: "factorify.stage_id", value: { stringValue: s.stage_id } },
              { key: "factorify.stage_kind", value: { stringValue: s.stage_kind } },
              { key: "factorify.cost_millicents", value: { intValue: s.cost_millicents } },
              ...(s.worker_id ? [{ key: "factorify.worker_id", value: { stringValue: s.worker_id } }] : []),
              ...(s.session_id ? [{ key: "factorify.session_id", value: { stringValue: s.session_id } }] : []),
            ],
          })),
        },
      ],
    },
  ],
});

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, RunSpanError> =>
  Effect.try({
    try: body,
    catch: (err) => new RunSpanError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** The run spans service on the control-plane database. */
export const makeRunSpans = (db: ControlPlaneSqlite) => ({
  /** Record a completed stage as a span ending now; a negative duration counts as zero. */
  record: (input: RunSpanInput): Effect.Effect<RunSpan, RunSpanError> =>
    attempt("run", () => {
      const now = Date.now();
      return db
        .insert(runSpans)
        .values({
          id: `spn_${randomUUID().slice(0, 12)}`,
          trace_id: deriveW3cTraceId(input.runId),
          span_id: newSpanId(),
          parent_span_id: input.parentSpanId ?? null,
          run_id: input.runId,
          stage_id: input.stageId,
          stage_kind: input.stageKind,
          status: input.status,
          worker_id: input.workerId ?? null,
          session_id: input.sessionId ?? null,
          started_at: new Date(now - Math.max(0, input.durationMs)).toISOString(),
          ended_at: new Date(now).toISOString(),
          duration_ms: input.durationMs,
          cost_millicents: input.costMillicents ?? 0,
          metadata_json: JSON.stringify(input.metadata ?? {}),
        })
        .returning()
        .get();
    }),

  /** A run's spans, earliest start first. */
  listForRun: (runId: string): Effect.Effect<ReadonlyArray<RunSpan>, RunSpanError> =>
    attempt("all", () =>
      db.select().from(runSpans).where(eq(runSpans.run_id, runId)).orderBy(asc(runSpans.started_at)).all(),
    ),
});

export type RunSpans = ReturnType<typeof makeRunSpans>;
