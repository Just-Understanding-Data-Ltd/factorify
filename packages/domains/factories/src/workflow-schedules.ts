/**
 * Workflow schedules on the control-plane SQLite database: cron-driven run creation. The
 * schedule owns its overlap policy (skip, allow, buffer_one, cancel_other), batch size and
 * idempotency keys; queues, arms and runs are created through their owning domains inside the
 * same BEGIN IMMEDIATE transaction.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, lte, or } from "drizzle-orm";
import { Data, Effect, Option } from "effect";
import { resolveRunArm, seedFromKey } from "@domains/bandit-arms";
import {
  activeScheduleRunIds,
  appendFactoryEvent,
  cancelRunInTransaction,
  type FactoryEventEnvelope,
  factoryRefusal,
  insertQueuedRootRun,
  makeFactoryEventEnvelope,
  RunCancellationError,
  runExistsForInput,
} from "@domains/factory-runs";
import { ensureIntakeQueue } from "@domains/queues";
import { type ControlPlaneSqlite, decodeJson, newId, parseJsonObject, sqliteAttempt } from "@factorify/runtime";
import { computeDueSlots, computeNextFireIso, computeUpcomingFireIsos, parseCronExpression } from "./schedule";
import { workflowSchedules } from "./schema";

export type WorkflowSchedule = typeof workflowSchedules.$inferSelect;
type SchedulePriority = WorkflowSchedule["priority"];

export interface WorkflowScheduleView extends WorkflowSchedule {
  readonly upcomingRuns: ReadonlyArray<string>;
}

export interface CreateScheduleInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly factoryId: string;
  readonly queueId?: string | undefined;
  readonly armId?: string | undefined;
  readonly cronExpr: string;
  readonly timezone?: string | undefined;
  readonly status?: WorkflowSchedule["status"] | undefined;
  readonly overlapPolicy?: WorkflowSchedule["overlap_policy"] | undefined;
  readonly batchSize?: number | undefined;
  readonly priority?: SchedulePriority | undefined;
  readonly payloadJson?: string | undefined;
}

/** Any field of a schedule but its id; an absent or undefined field keeps its current value. */
export type UpdateScheduleInput = {
  readonly [K in Exclude<keyof CreateScheduleInput, "id">]?: CreateScheduleInput[K] | undefined;
};

export interface ScheduleTriggerOutcome {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly factoryId: string;
  readonly queueId: string;
  /** `missed`: a tick found every due slot older than the catch-up window and skipped them. */
  readonly outcome: "triggered" | "skipped" | "missed" | "buffered" | "duplicate";
  readonly createdRunIds: ReadonlyArray<string>;
  readonly nextRunAt: string;
  /** What a tick recorded (the runs it cancelled under cancel_other, then its own outcome), for the caller to announce after commit. */
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
}

export class WorkflowScheduleError extends Data.TaggedError("WorkflowScheduleError")<{
  readonly code: "bad_request" | "not_found" | "conflict" | "db_error";
  readonly message: string;
}> {}

/** Who fires a schedule on a tick, and why it cancels earlier runs under cancel_other (INV-DISPATCH-021). */
const SCHEDULER_ACTOR = "system:scheduler";
const SCHEDULE_OVERLAP = "schedule_overlap";

/**
 * Cancel a cancel_other schedule's earlier open runs through the run cancellation, in the firing
 * transaction: one no worker holds ends cancelled at once, a running one gets a cancel request its
 * attempt honours. Returns the events recorded.
 */
const cancelEarlierRuns = (
  tx: ControlPlaneSqlite,
  runIds: ReadonlyArray<string>,
  at: string,
): ReadonlyArray<FactoryEventEnvelope> =>
  runIds.flatMap((runId) => {
    const cancelled = cancelRunInTransaction(tx, { runId, actor: SCHEDULER_ACTOR, reason: SCHEDULE_OVERLAP, at });
    return cancelled instanceof RunCancellationError ? [] : cancelled.events;
  });

/** Schedule-created intake queues start with these AIMD bounds. */
const SCHEDULE_QUEUE = { maxConcurrency: 4, cwnd: 2, ssthresh: 4 } as const;
const MAX_BATCH = 50;

const clampBatch = (size: number): number => Math.max(1, Math.min(MAX_BATCH, Math.floor(size)));

const notFound = (id: string) => new WorkflowScheduleError({ code: "not_found", message: `Schedule "${id}" not found` });

const badRequest = (message: string) => new WorkflowScheduleError({ code: "bad_request", message });

const toView = (row: WorkflowSchedule, now: Date = new Date()): WorkflowScheduleView => ({
  ...row,
  upcomingRuns: row.status === "active" ? computeUpcomingFireIsos(row.cron_expr, row.timezone, 3, now) : [],
});

/** Run a synchronous Drizzle body, reporting driver failures (a duplicate id is a conflict). */
const attempt = sqliteAttempt((failure) => new WorkflowScheduleError(failure));

const validatePayloadJson = (raw: string): Effect.Effect<string, WorkflowScheduleError> => {
  const text = raw.trim() || "{}";
  return Option.isSome(decodeJson(text)) ? Effect.succeed(text) : Effect.fail(badRequest("payloadJson must be valid JSON"));
};

const validateCron = (cronExpr: string, timezone: string): Effect.Effect<void, WorkflowScheduleError> => {
  const parsed = parseCronExpression(cronExpr, timezone);
  return parsed.ok ? Effect.void : Effect.fail(badRequest(parsed.message));
};

const selectSchedule = (db: ControlPlaneSqlite, id: string): WorkflowSchedule | undefined =>
  db.select().from(workflowSchedules).where(eq(workflowSchedules.id, id)).get();

/** The view of a row a transaction wrote and read back; no row means it was deleted meanwhile. */
const viewOrNotFound = (id: string, now: Date) => (row: WorkflowSchedule | undefined) =>
  row ? Effect.succeed(toView(row, now)) : Effect.fail(notFound(id));

const tickEventType = (outcome: ScheduleTriggerOutcome["outcome"]) =>
  outcome === "missed" ? "schedule_missed" : outcome === "skipped" ? "schedule_skipped" : "schedule_triggered";

/**
 * How a schedule is fired: by an operator, at once and whatever its state, or by the ticker, which
 * fires only a live due slot (INV-DISPATCH-019, 020).
 */
type TriggerMode = { readonly kind: "manual" } | { readonly kind: "tick"; readonly catchUpWindowSec: number };

/**
 * Fire one schedule under its overlap policy, creating up to batch_size runs, in one transaction.
 * Undefined when the schedule is gone or, for a tick, no longer active and due: the ticker's read
 * happened outside this transaction, so a pause, a delete or another ticker's fire since then wins.
 */
const triggerInTx = (
  tx: ControlPlaneSqlite,
  scheduleId: string,
  now: Date,
  mode: TriggerMode,
): ScheduleTriggerOutcome | WorkflowScheduleError | undefined => {
  const manual = mode.kind === "manual";
  const ts = now.toISOString();
  const row = selectSchedule(tx, scheduleId);
  if (!row) return undefined;

  const slotDue = row.next_run_at <= ts;
  const activeRunIds = activeScheduleRunIds(tx, row.id);
  if (mode.kind === "tick") {
    const bufferedFireReady = row.buffered_pending === 1 && activeRunIds.length === 0;
    if (row.status !== "active" || (!slotDue && !bufferedFireReady)) return undefined;
  }

  const nextRunAt = manual
    ? row.next_run_at
    : (computeNextFireIso(row.cron_expr, row.timezone, now) ?? new Date(now.getTime() + 60_000).toISOString());
  // Of the slots that passed since the last tick the latest is decided on, and each earlier one is counted as skipped.
  const due = !manual && slotDue ? computeDueSlots(row.cron_expr, row.timezone, row.next_run_at, now) : undefined;

  /**
   * Leave the schedule as this firing changed it, and record what a tick did in the same transaction,
   * for once next_run_at has moved on nothing can. An operator's trigger is recorded by its use case.
   */
  const settle = (
    kind: ScheduleTriggerOutcome["outcome"],
    skippedSlots: number,
    change: Partial<Pick<WorkflowSchedule, "buffered_pending" | "last_error" | "last_run_at" | "last_run_id">>,
    createdRunIds: ReadonlyArray<string> = [],
    events: ReadonlyArray<FactoryEventEnvelope> = [],
  ): ScheduleTriggerOutcome => {
    tx.update(workflowSchedules)
      .set({
        ...change,
        total_runs: row.total_runs + createdRunIds.length,
        skipped_runs: row.skipped_runs + skippedSlots,
        next_run_at: nextRunAt,
        updated_at: ts,
      })
      .where(eq(workflowSchedules.id, row.id))
      .run();
    return {
      scheduleId: row.id,
      scheduleName: row.name,
      factoryId: row.factory_id,
      queueId: row.queue_id,
      outcome: kind,
      createdRunIds,
      nextRunAt,
      events: manual
        ? events
        : [
            ...events,
            appendFactoryEvent(
              tx,
              makeFactoryEventEnvelope({
                eventType: tickEventType(kind),
                actor: SCHEDULER_ACTOR,
                factoryId: row.factory_id,
                payload: { scheduleId: row.id, outcome: kind, createdCount: createdRunIds.length, skippedSlots },
              }),
            ).event,
          ],
    };
  };
  const earlier = due?.earlier ?? 0;

  // A schedule outlives its factory's workflow: an operator is told at once, a tick says so on the schedule.
  const refusal = factoryRefusal(tx, row.factory_id);
  if (refusal !== undefined) {
    if (manual) return badRequest(refusal);
    return settle("skipped", earlier + (due ? 1 : 0) + row.buffered_pending, { last_error: refusal, buffered_pending: 0 });
  }

  // A slot older than the catch-up window (after downtime) is skipped, not fired late.
  if (mode.kind === "tick" && due && Date.parse(due.latest) < now.getTime() - mode.catchUpWindowSec * 1000) {
    return settle("missed", earlier + 1, {});
  }

  // Automatic ticks honour the overlap policy against every earlier run still in flight.
  let cancelEvents: ReadonlyArray<FactoryEventEnvelope> = [];
  if (!manual && activeRunIds.length > 0 && row.overlap_policy !== "allow") {
    if (row.overlap_policy === "skip") return settle("skipped", earlier + 1, {});
    if (row.overlap_policy === "cancel_other") cancelEvents = cancelEarlierRuns(tx, activeRunIds, ts);
    // A slot waits while a run is open: under cancel_other one that a worker still holds, until it has stopped. One waits at most.
    if (activeScheduleRunIds(tx, row.id).length > 0) {
      return settle("buffered", earlier + row.buffered_pending, { buffered_pending: 1 }, [], cancelEvents);
    }
  }

  ensureIntakeQueue(tx, { id: row.queue_id, ...SCHEDULE_QUEUE, updatedAt: ts });

  const scheduledKey = manual ? ts : (due?.latest ?? `buffered:${ts}`);
  const count = clampBatch(row.batch_size);
  const schedulePayload = parseJsonObject(row.payload_json);
  const createdRunIds: Array<string> = [];

  for (let i = 0; i < count; i += 1) {
    const idemKey = manual
      ? `sched:${row.id}:manual:${randomUUID().slice(0, 8)}:${i}`
      : `sched:${row.id}:${scheduledKey}:${i}`;
    const inputHash = createHash("sha256").update(idemKey).digest("hex").slice(0, 24);
    if (runExistsForInput(tx, row.factory_id, inputHash)) continue;

    const arm = resolveRunArm(tx, row.factory_id, row.arm_id, seedFromKey(idemKey));

    const runId = newId("run_sched", 10);
    insertQueuedRootRun(tx, {
      id: runId,
      factoryId: row.factory_id,
      queueId: row.queue_id,
      armId: arm.armId,
      title: count > 1 ? `${row.name} (#${i + 1}/${count})` : row.name,
      inputSha256: inputHash,
      priority: row.priority,
      manifestJson: JSON.stringify({
        scheduleId: row.id,
        scheduleName: row.name,
        scheduledFor: scheduledKey,
        cronExpr: row.cron_expr,
        timezone: row.timezone,
        armId: arm.armId,
        armSelectionMode: row.arm_id === "auto" ? "bandit-auto" : "pinned",
        armSelectionReason: arm.reason,
        config: { ...arm.config, ...schedulePayload },
        payload: schedulePayload,
      }),
      createdAt: ts,
    });
    createdRunIds.push(runId);
  }

  // Only the buffered slot's own firing uses it up, except that under cancel_other a newer slot takes its place.
  const replaced = due && row.overlap_policy === "cancel_other" ? row.buffered_pending : 0;
  return settle(
    createdRunIds.length > 0 ? "triggered" : "duplicate",
    earlier + replaced,
    {
      last_run_at: ts,
      last_run_id: createdRunIds[createdRunIds.length - 1] ?? row.last_run_id,
      last_error: null,
      buffered_pending: manual || due ? row.buffered_pending - replaced : 0,
    },
    createdRunIds,
    cancelEvents,
  );
};

/** The schedules service on the control-plane database. */
export const makeWorkflowSchedules = (db: ControlPlaneSqlite) => {
  const inTransaction = <A>(body: Parameters<typeof db.transaction<A>>[0]) =>
    attempt("tx", () => db.transaction(body, { behavior: "immediate" }));

  const fire = (scheduleId: string, now: Date, mode: TriggerMode) =>
    inTransaction((tx) => triggerInTx(tx, scheduleId, now, mode)).pipe(
      Effect.flatMap((fired) => (fired instanceof WorkflowScheduleError ? Effect.fail(fired) : Effect.succeed(fired))),
    );

  return {
    listSchedules: (): Effect.Effect<ReadonlyArray<WorkflowScheduleView>, WorkflowScheduleError> =>
      attempt("all", () => db.select().from(workflowSchedules).orderBy(desc(workflowSchedules.created_at)).all()).pipe(
        Effect.map((rows) => rows.map((row) => toView(row))),
      ),

    getSchedule: (id: string): Effect.Effect<WorkflowScheduleView | null, WorkflowScheduleError> =>
      attempt("get", () => selectSchedule(db, id)).pipe(Effect.map((row) => (row ? toView(row) : null))),

    createSchedule: (input: CreateScheduleInput): Effect.Effect<WorkflowScheduleView, WorkflowScheduleError> =>
      Effect.gen(function* () {
        const name = input.name.trim();
        const factoryId = input.factoryId.trim();
        if (!name || !factoryId) return yield* badRequest("name and factoryId are required");
        const timezone = input.timezone?.trim() || "UTC";
        yield* validateCron(input.cronExpr, timezone);
        const payloadJson = yield* validatePayloadJson(input.payloadJson ?? "{}");
        const now = new Date();
        const ts = now.toISOString();
        const nextRunAt = computeNextFireIso(input.cronExpr, timezone, now);
        if (!nextRunAt) return yield* badRequest("Unable to compute next fire time for cron expression");

        const id = input.id?.trim() || newId("sch");
        const queueId = input.queueId?.trim() || "default";
        return yield* inTransaction((tx) => {
          ensureIntakeQueue(tx, { id: queueId, ...SCHEDULE_QUEUE, updatedAt: ts });
          tx.insert(workflowSchedules)
            .values({
              id,
              name,
              factory_id: factoryId,
              queue_id: queueId,
              arm_id: input.armId?.trim() || "auto",
              cron_expr: input.cronExpr.trim(),
              timezone,
              status: input.status ?? "active",
              overlap_policy: input.overlapPolicy ?? "skip",
              batch_size: clampBatch(input.batchSize ?? 1),
              priority: input.priority ?? "normal",
              payload_json: payloadJson,
              next_run_at: nextRunAt,
              created_at: ts,
              updated_at: ts,
            })
            .run();
          return selectSchedule(tx, id);
        }).pipe(Effect.flatMap(viewOrNotFound(id, now)));
      }),

    updateSchedule: (id: string, patch: UpdateScheduleInput): Effect.Effect<WorkflowScheduleView, WorkflowScheduleError> =>
      Effect.gen(function* () {
        const existing = yield* attempt("get", () => selectSchedule(db, id));
        if (!existing) return yield* notFound(id);
        const cronExpr = patch.cronExpr !== undefined ? patch.cronExpr.trim() : existing.cron_expr;
        const timezone = patch.timezone !== undefined ? patch.timezone.trim() || "UTC" : existing.timezone;
        yield* validateCron(cronExpr, timezone);
        const payloadJson =
          patch.payloadJson !== undefined ? yield* validatePayloadJson(patch.payloadJson) : existing.payload_json;
        const now = new Date();
        const ts = now.toISOString();
        // A new cron or zone, or resuming a paused schedule, restarts the clock from now. A resumed one drops the slot it held.
        const resumed = existing.status === "paused" && patch.status === "active";
        const recompute = cronExpr !== existing.cron_expr || timezone !== existing.timezone || resumed;
        const nextRunAt = recompute
          ? (computeNextFireIso(cronExpr, timezone, now) ?? existing.next_run_at)
          : existing.next_run_at;

        return yield* inTransaction((tx) => {
          tx.update(workflowSchedules)
            .set({
              name: patch.name?.trim() || existing.name,
              factory_id: patch.factoryId?.trim() || existing.factory_id,
              queue_id: patch.queueId?.trim() || existing.queue_id,
              arm_id: patch.armId?.trim() || existing.arm_id,
              cron_expr: cronExpr,
              timezone,
              status: patch.status ?? existing.status,
              overlap_policy: patch.overlapPolicy ?? existing.overlap_policy,
              batch_size: patch.batchSize !== undefined ? clampBatch(patch.batchSize) : existing.batch_size,
              priority: patch.priority ?? existing.priority,
              payload_json: payloadJson,
              next_run_at: nextRunAt,
              ...(resumed ? { buffered_pending: 0 } : {}),
              updated_at: ts,
            })
            .where(eq(workflowSchedules.id, id))
            .run();
          return selectSchedule(tx, id);
        }).pipe(Effect.flatMap(viewOrNotFound(id, now)));
      }),

    deleteSchedule: (id: string): Effect.Effect<boolean, WorkflowScheduleError> =>
      inTransaction((tx) => Number(tx.delete(workflowSchedules).where(eq(workflowSchedules.id, id)).run().changes) > 0),

    triggerScheduleNow: (id: string): Effect.Effect<ScheduleTriggerOutcome, WorkflowScheduleError> =>
      fire(id, new Date(), { kind: "manual" }).pipe(
        Effect.flatMap((result) => (result ? Effect.succeed(result) : Effect.fail(notFound(id)))),
      ),

    /**
     * Fire every active schedule whose next_run_at has passed, plus those holding a buffered slot
     * whose earlier runs have all finished. Each candidate is checked again inside its firing
     * transaction, and a slot older than `catchUpWindowSec` is skipped as missed. One that cannot be
     * fired is logged and stays due; the others still fire.
     */
    tickDueSchedules: (
      now: Date,
      catchUpWindowSec: number,
    ): Effect.Effect<ReadonlyArray<ScheduleTriggerOutcome>, WorkflowScheduleError> =>
      Effect.gen(function* () {
        const ts = now.toISOString();
        const due = yield* attempt("all", () =>
          db
            .select({ id: workflowSchedules.id })
            .from(workflowSchedules)
            .where(
              and(
                eq(workflowSchedules.status, "active"),
                or(lte(workflowSchedules.next_run_at, ts), eq(workflowSchedules.buffered_pending, 1)),
              ),
            )
            .orderBy(asc(workflowSchedules.next_run_at))
            .all(),
        );
        const outcomes: Array<ScheduleTriggerOutcome> = [];
        for (const { id } of due) {
          const fired = yield* fire(id, now, { kind: "tick", catchUpWindowSec }).pipe(
            Effect.catch((error) => Effect.logWarning(`Schedule "${id}" could not be fired: ${error.message}`)),
          );
          if (fired) outcomes.push(fired);
        }
        return outcomes;
      }),
  };
};

export type WorkflowSchedules = ReturnType<typeof makeWorkflowSchedules>;
