/**
 * Workflow schedules on the control-plane SQLite database: cron-driven run creation. The
 * schedule owns its overlap policy (skip, allow, buffer_one, cancel_other), batch size and
 * idempotency keys; queues, arms and runs are created through their owning domains inside the
 * same BEGIN IMMEDIATE transaction.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { Effect } from "effect";
import { currentPacing, type PacingSettings, resolveRunArm, seedFromKey } from "@domains/bandit-arms";
import {
  activeScheduleRunIds,
  appendFactoryEvent,
  cancelRunInTransaction,
  type FactoryEventEnvelope,
  factoryRefusal,
  inputRefusal,
  insertQueuedRootRun,
  makeFactoryEventEnvelope,
  runExistsForInput,
  workspaceStartRefusal,
} from "@domains/factory-runs";
import { ensureIntakeQueue } from "@domains/queues";
import { attempt, ControlPlaneError, type ControlPlaneSqlite, inTransaction, newId, parseJsonObject, refuse } from "@factorify/runtime";
import { computeDueSlots, computeNextFire } from "./schedule";
import type { ScheduleFiringSchema, WorkflowScheduleView } from "./schedule-schema";
import { LEFT_OUT, MISSED, scheduleViewer, type WorkflowSchedule } from "./schedule-views";
import { workflowSchedules } from "./schema";
import { type CreateScheduleInput, MAX_BATCH_SIZE, type UpdateScheduleInput } from "./trigger-inputs";
import { scheduleMisfit } from "./trigger-fit";
import { targetAfter } from "./trigger-target";

type ScheduleTriggerOutcome = typeof ScheduleFiringSchema.Type & {
  /** What a tick recorded (the runs it cancelled under cancel_other, then its own outcome), for the caller to announce after commit. */
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
};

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
    return cancelled instanceof ControlPlaneError ? [] : cancelled.events;
  });

const SMALL_STEP_MS = 3_600_000;

/** A schedule from before other numbers were refused may still have one. */
const clampBatch = (size: number): number => Math.max(1, Math.min(MAX_BATCH_SIZE, Math.floor(size)));

const notFound = (id: string) => refuse("not_found", `Schedule "${id}" not found`);

/** The payload as it is stored, or why it cannot be. */
const payloadText = (raw: string): string | ControlPlaneError => {
  const text = raw.trim() || "{}";
  const refusal = inputRefusal(text);
  return refusal === undefined ? text : refuse("bad_request", refusal);
};

/**
 * Why its runs could only fail, where something of that has changed: a schedule that did not fit before can still be
 * paused or renamed. One of a factory that can run nothing is saved, and says so.
 */
const misfitOf = (db: ControlPlaneSqlite, { factory_id, payload_json }: Pick<WorkflowSchedule, "factory_id" | "payload_json">, before?: WorkflowSchedule): ControlPlaneError | undefined => {
  if ((before?.factory_id === factory_id && before.payload_json === payload_json) || factoryRefusal(db, factory_id) !== undefined) return undefined;
  const why = scheduleMisfit(db, factory_id)(parseJsonObject(payload_json));
  return why === undefined ? undefined : refuse("bad_request", why);
};

/** When a schedule with these times is first due after `now`, or the refusal of one that never is. */
const firstTime = (cronExpr: string, timezone: string, now: Date): string | ControlPlaneError => {
  const first = computeNextFire(cronExpr, timezone, now);
  return first.ok ? first.at : refuse("bad_request", first.message);
};

const selectSchedule = (db: ControlPlaneSqlite, id: string): WorkflowSchedule | undefined =>
  db.select().from(workflowSchedules).where(eq(workflowSchedules.id, id)).get();

/** What stands for one run of a slot, so that the slot is fired once: the hash of it is the run's input. */
const slotKey = (scheduleId: string, slot: string, i: number): string => `sched:${scheduleId}:${slot}:${i}`;
const inputHashOf = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 24);

/**
 * The first slot after `now` that has no run yet, as one was fired already when the clock was ahead of what
 * it is now, or why there is none.
 */
const nextSlot = (db: ControlPlaneSqlite, row: WorkflowSchedule, now: Date): ReturnType<typeof computeNextFire> => {
  let slot = computeNextFire(row.cron_expr, row.timezone, now);
  while (slot.ok && runExistsForInput(db, row.factory_id, inputHashOf(slotKey(row.id, slot.at, 0)))) {
    slot = computeNextFire(row.cron_expr, row.timezone, new Date(slot.at));
  }
  return slot;
};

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
  pacingSettings: PacingSettings,
): ScheduleTriggerOutcome | ControlPlaneError | undefined => {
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

  const next = manual ? { ok: true as const, at: row.next_run_at } : nextSlot(tx, row, now);
  if (!next.ok) {
    // Nobody knows when it is due, so it starts nothing and stays as it is. Every tick finds it again: the reason is written once.
    if (row.last_error !== next.message) {
      tx.update(workflowSchedules).set({ last_error: next.message, updated_at: ts }).where(eq(workflowSchedules.id, row.id)).run();
    }
    return undefined;
  }
  const nextRunAt = next.at;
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
  const schedulePayload = parseJsonObject(row.payload_json);
  const refusal = factoryRefusal(tx, row.factory_id) ?? scheduleMisfit(tx, row.factory_id)(schedulePayload);
  if (refusal !== undefined) {
    if (manual) return refuse("bad_request", refusal);
    return settle("skipped", earlier + (due ? 1 : 0) + row.buffered_pending, { last_error: refusal, buffered_pending: 0 });
  }

  // A workspace that has spent its month starts nothing (INV-DISPATCH-120): the slot is left out, and the schedule says why.
  const overBudget = workspaceStartRefusal(tx, row.workspace_id, ts);
  if (overBudget !== undefined) {
    if (manual) return overBudget;
    return settle("skipped", earlier + (due ? 1 : 0) + row.buffered_pending, { last_error: overBudget.message, buffered_pending: 0 });
  }

  // A slot older than the catch-up window (after downtime) is skipped, not fired late.
  if (mode.kind === "tick" && due && Date.parse(due.latest) < now.getTime() - mode.catchUpWindowSec * 1000) {
    return settle("missed", earlier + 1, { last_error: MISSED });
  }

  // Automatic ticks honour the overlap policy against every earlier run still in flight.
  let cancelEvents: ReadonlyArray<FactoryEventEnvelope> = [];
  if (!manual && activeRunIds.length > 0 && row.overlap_policy !== "allow") {
    if (row.overlap_policy === "skip") return settle("skipped", earlier + 1, { last_error: LEFT_OUT });
    if (row.overlap_policy === "cancel_other") cancelEvents = cancelEarlierRuns(tx, activeRunIds, ts);
    // A slot waits while a run is open: under cancel_other one that a worker still holds, until it has stopped. One waits at most.
    if (activeScheduleRunIds(tx, row.id).length > 0) {
      return settle("buffered", earlier + row.buffered_pending, { buffered_pending: 1 }, [], cancelEvents);
    }
  }

  ensureIntakeQueue(tx, { id: row.queue_id, updatedAt: ts });

  const scheduledKey = manual ? ts : (due?.latest ?? `buffered:${ts}`);
  const count = clampBatch(row.batch_size);
  const pacing = currentPacing(tx, pacingSettings, now.getTime());
  const createdRunIds: Array<string> = [];

  for (let i = 0; i < count; i += 1) {
    const idemKey = slotKey(row.id, manual ? `manual:${randomUUID().slice(0, 8)}` : scheduledKey, i);
    const inputHash = inputHashOf(idemKey);
    if (runExistsForInput(tx, row.factory_id, inputHash)) continue;

    const arm = resolveRunArm(tx, row.factory_id, row.arm_id, pacing, seedFromKey(idemKey));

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
        ...arm.why,
        config: { ...arm.config, ...schedulePayload },
        payload: schedulePayload,
      }),
      workspaceId: row.workspace_id,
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

/** The schedules service on the control-plane database. The settings of pacing are read each time a schedule is fired. */
export const makeWorkflowSchedules = (db: ControlPlaneSqlite, pacingSettings: () => PacingSettings) => {
  const fire = (scheduleId: string, now: Date, mode: TriggerMode) => inTransaction(db, (tx) => triggerInTx(tx, scheduleId, now, mode, pacingSettings()));

  /**
   * Put the next slot of a schedule back to the first one after `now` when it lies later: a clock that was
   * ahead moved it on, and nothing would fire until then (INV-DISPATCH-057). A clock that was ahead by less
   * than an hour has nothing to make up for: the slots until then were decided on, and one that was skipped
   * or held back has left no run that says so.
   */
  const putBack = (row: WorkflowSchedule, now: Date) =>
    Effect.gen(function* () {
      const ahead = Date.parse(row.updated_at) - now.getTime();
      if (ahead > 0 && ahead < SMALL_STEP_MS) return;
      const next = yield* attempt("get", () => nextSlot(db, row, now));
      if (!next.ok || next.at >= row.next_run_at) return;
      const nextRunAt = next.at;
      const { changes } = yield* attempt("run", () =>
        db
          .update(workflowSchedules)
          .set({ next_run_at: nextRunAt, updated_at: now.toISOString() })
          // Not when somebody changed it since it was read.
          .where(and(eq(workflowSchedules.id, row.id), eq(workflowSchedules.updated_at, row.updated_at)))
          .run(),
      );
      if (Number(changes) > 0) yield* Effect.logWarning(`Schedule "${row.id}" waited for ${row.next_run_at}, as the clock was ahead. It goes on at ${nextRunAt}`);
    });

  return {
    listSchedules: (): Effect.Effect<ReadonlyArray<WorkflowScheduleView>, ControlPlaneError> =>
      attempt("all", () => {
        const rows = db.select().from(workflowSchedules).orderBy(desc(workflowSchedules.created_at)).all();
        return rows.map(scheduleViewer(db, rows));
      }),

    getSchedule: (id: string): Effect.Effect<WorkflowScheduleView | null, ControlPlaneError> =>
      attempt("get", () => {
        const row = selectSchedule(db, id);
        return row ? scheduleViewer(db, [row])(row) : null;
      }),

    createSchedule: (input: CreateScheduleInput): Effect.Effect<WorkflowScheduleView, ControlPlaneError> =>
      inTransaction(db, (tx) => {
        const name = input.name.trim();
        const factoryId = input.factoryId.trim();
        if (!name || !factoryId) return refuse("bad_request", "name and factoryId are required");
        const timezone = input.timezone?.trim() || "UTC";
        const now = new Date();
        const ts = now.toISOString();
        const nextRunAt = firstTime(input.cronExpr, timezone, now);
        if (nextRunAt instanceof ControlPlaneError) return nextRunAt;
        const payloadJson = payloadText(input.payloadJson ?? "{}");
        if (payloadJson instanceof ControlPlaneError) return payloadJson;
        const misfit = misfitOf(tx, { factory_id: factoryId, payload_json: payloadJson });
        if (misfit) return misfit;

        const queueId = input.queueId?.trim() || "default";
        ensureIntakeQueue(tx, { id: queueId, updatedAt: ts });
        const row = tx
          .insert(workflowSchedules)
          .values({
            id: input.id?.trim() || newId("sch"),
            name,
            factory_id: factoryId,
            queue_id: queueId,
            arm_id: input.armId?.trim() || "auto",
            cron_expr: input.cronExpr.trim(),
            timezone,
            status: input.status ?? "active",
            overlap_policy: input.overlapPolicy ?? "skip",
            batch_size: input.batchSize ?? 1,
            priority: input.priority ?? "normal",
            payload_json: payloadJson,
            next_run_at: nextRunAt,
            workspace_id: input.workspaceId ?? null,
            created_at: ts,
            updated_at: ts,
          })
          .returning()
          .get();
        return scheduleViewer(tx, [row], now)(row);
      }),

    updateSchedule: (id: string, patch: UpdateScheduleInput): Effect.Effect<WorkflowScheduleView, ControlPlaneError> =>
      inTransaction(db, (tx) => {
        const existing = selectSchedule(tx, id);
        if (!existing) return notFound(id);
        const cronExpr = patch.cronExpr !== undefined ? patch.cronExpr.trim() : existing.cron_expr;
        const timezone = patch.timezone !== undefined ? patch.timezone.trim() || "UTC" : existing.timezone;
        const now = new Date();
        // A new cron or zone, or resuming a paused schedule, restarts the clock from now. A resumed one drops the slot it held.
        const resumed = existing.status === "paused" && patch.status === "active";
        const restarted = cronExpr !== existing.cron_expr || timezone !== existing.timezone || resumed;
        // Only then are its times looked at: one that can no longer be read can still be paused or renamed.
        const nextRunAt = restarted ? firstTime(cronExpr, timezone, now) : existing.next_run_at;
        if (nextRunAt instanceof ControlPlaneError) return nextRunAt;
        const payloadJson = patch.payloadJson !== undefined ? payloadText(patch.payloadJson) : existing.payload_json;
        if (payloadJson instanceof ControlPlaneError) return payloadJson;
        const target = targetAfter(existing, patch);
        const misfit = misfitOf(tx, { ...target, payload_json: payloadJson }, existing);
        if (misfit) return misfit;
        const row = {
          ...existing,
          name: patch.name?.trim() || existing.name,
          ...target,
          cron_expr: cronExpr,
          timezone,
          status: patch.status ?? existing.status,
          overlap_policy: patch.overlapPolicy ?? existing.overlap_policy,
          batch_size: patch.batchSize ?? existing.batch_size,
          priority: patch.priority ?? existing.priority,
          payload_json: payloadJson,
          next_run_at: nextRunAt,
          // Null takes it away, and a patch that does not name it keeps it.
          workspace_id: patch.workspaceId === undefined ? existing.workspace_id : patch.workspaceId,
          ...(restarted ? { last_error: null } : {}),
          ...(resumed ? { buffered_pending: 0 } : {}),
          updated_at: now.toISOString(),
        };
        tx.update(workflowSchedules).set(row).where(eq(workflowSchedules.id, id)).run();
        return scheduleViewer(tx, [row], now)(row);
      }),

    deleteSchedule: (id: string): Effect.Effect<boolean, ControlPlaneError> =>
      inTransaction(db, (tx) => Number(tx.delete(workflowSchedules).where(eq(workflowSchedules.id, id)).run().changes) > 0),

    triggerScheduleNow: (id: string): Effect.Effect<ScheduleTriggerOutcome, ControlPlaneError> =>
      fire(id, new Date(), { kind: "manual" }).pipe(
        Effect.flatMap((result) => (result ? Effect.succeed(result) : Effect.fail(notFound(id)))),
      ),

    /**
     * Fire every active schedule whose next_run_at has passed, plus those holding a buffered slot
     * whose earlier runs have all finished. Each candidate is checked again inside its firing
     * transaction, and a slot older than `catchUpWindowSec` is skipped as missed. One that cannot be
     * fired is logged and stays due; the others still fire. The clock may have been ahead since the last
     * tick, so the schedules that are not due are looked at as well.
     */
    tickDueSchedules: (
      now: Date,
      catchUpWindowSec: number,
    ): Effect.Effect<ReadonlyArray<ScheduleTriggerOutcome>, ControlPlaneError> =>
      Effect.gen(function* () {
        const ts = now.toISOString();
        const active = yield* attempt("all", () =>
          db.select().from(workflowSchedules).where(eq(workflowSchedules.status, "active")).orderBy(asc(workflowSchedules.next_run_at)).all(),
        );
        const outcomes: Array<ScheduleTriggerOutcome> = [];
        for (const row of active) {
          const fired = yield* Effect.gen(function* () {
            const isDue = row.next_run_at <= ts;
            if (!isDue) yield* putBack(row, now);
            return isDue || row.buffered_pending === 1 ? yield* fire(row.id, now, { kind: "tick", catchUpWindowSec }) : undefined;
          }).pipe(Effect.catch((error) => Effect.logWarning(`Schedule "${row.id}" could not be fired: ${error.message}`)));
          if (fired) outcomes.push(fired);
        }
        return outcomes;
      }),
  };
};

export type WorkflowSchedules = ReturnType<typeof makeWorkflowSchedules>;
