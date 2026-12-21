/**
 * Schedules: cron-driven run creation. An operator creates, edits, pauses, triggers and deletes
 * schedules; every change is audited, instrumented and announced on the event bus.
 */
import { Effect } from "effect";
import { CRON_PRESETS, type WorkflowScheduleError } from "@tx-agent-kit/factories";
import { ControlPlaneError } from "../schemas";
import { useCase } from "../use-case";
import * as contract from "../catalog/schedules";

const notFound = (scheduleId: string) =>
  new ControlPlaneError({ code: "not_found", message: `Schedule "${scheduleId}" not found` });

const fromScheduleError = ({ code, message }: WorkflowScheduleError) => new ControlPlaneError({ code, message });

export const listSchedules = useCase({
  ...contract.listSchedules,
  deps: ["schedules"],
  run: (deps) =>
    deps.schedules.listSchedules().pipe(
      Effect.mapError(fromScheduleError),
      Effect.map((schedules) => ({ schedules, presets: CRON_PRESETS })),
    ),
});

export const createSchedule = useCase({
  ...contract.createSchedule,
  deps: ["schedules", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const schedule = yield* deps.schedules.createSchedule(input).pipe(Effect.mapError(fromScheduleError));
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "schedule.created",
        resourceType: "schedule",
        resourceId: schedule.id,
        detail: {
          name: schedule.name,
          factoryId: schedule.factory_id,
          cronExpr: schedule.cron_expr,
          timezone: schedule.timezone,
        },
      });
      yield* deps.instrumentation.emit({
        eventType: "schedule_created",
        actor: "operator",
        factoryId: schedule.factory_id,
        payload: {
          scheduleId: schedule.id,
          cronExpr: schedule.cron_expr,
          timezone: schedule.timezone,
          nextRunAt: schedule.next_run_at,
        },
      });
      deps.bus.emit("schedule.updated", { scheduleId: schedule.id, status: schedule.status, action: "created" });
      return { ok: true as const, schedule };
    }),
});

export const triggerSchedule = useCase({
  ...contract.triggerSchedule,
  deps: ["schedules", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, { scheduleId }) =>
    Effect.gen(function* () {
      const { events, ...result } = yield* deps.schedules.triggerScheduleNow(scheduleId).pipe(Effect.mapError(fromScheduleError));
      // Committed with the firing; a manual trigger bypasses the overlap policy, so this is empty today.
      for (const event of events) deps.instrumentation.announce(event);
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "schedule.triggered",
        resourceType: "schedule",
        resourceId: scheduleId,
        detail: { outcome: result.outcome, createdCount: result.createdRunIds.length },
      });
      yield* deps.instrumentation.emit({
        eventType: result.outcome === "skipped" ? "schedule_skipped" : "schedule_triggered",
        actor: "operator",
        factoryId: result.factoryId,
        payload: {
          scheduleId: result.scheduleId,
          outcome: result.outcome,
          createdRunIds: result.createdRunIds.join(","),
        },
      });
      deps.bus.emit("schedule.triggered", {
        scheduleId: result.scheduleId,
        outcome: result.outcome,
        createdCount: result.createdRunIds.length,
      });
      return { ok: true as const, ...result };
    }),
});

export const getSchedule = useCase({
  ...contract.getSchedule,
  deps: ["schedules"],
  run: (deps, { scheduleId }) =>
    Effect.gen(function* () {
      const schedule = yield* deps.schedules.getSchedule(scheduleId).pipe(Effect.mapError(fromScheduleError));
      if (!schedule) return yield* notFound(scheduleId);
      return { schedule };
    }),
});

export const updateSchedule = useCase({
  ...contract.updateSchedule,
  deps: ["schedules", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, { scheduleId, ...changes }) =>
    Effect.gen(function* () {
      const schedule = yield* deps.schedules.updateSchedule(scheduleId, changes).pipe(Effect.mapError(fromScheduleError));
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "schedule.updated",
        resourceType: "schedule",
        resourceId: schedule.id,
        detail: { status: schedule.status, cronExpr: schedule.cron_expr, timezone: schedule.timezone },
      });
      yield* deps.instrumentation.emit({
        eventType: "schedule_updated",
        actor: "operator",
        factoryId: schedule.factory_id,
        payload: { scheduleId: schedule.id, status: schedule.status, nextRunAt: schedule.next_run_at },
      });
      deps.bus.emit("schedule.updated", { scheduleId: schedule.id, status: schedule.status, action: "updated" });
      return { ok: true as const, schedule };
    }),
});

export const deleteSchedule = useCase({
  ...contract.deleteSchedule,
  deps: ["schedules", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, { scheduleId }) =>
    Effect.gen(function* () {
      const deleted = yield* deps.schedules.deleteSchedule(scheduleId).pipe(Effect.mapError(fromScheduleError));
      if (!deleted) return yield* notFound(scheduleId);
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "schedule.deleted",
        resourceType: "schedule",
        resourceId: scheduleId,
        detail: {},
      });
      yield* deps.instrumentation.emit({ eventType: "schedule_deleted", actor: "operator", payload: { scheduleId } });
      deps.bus.emit("schedule.updated", { scheduleId, action: "deleted" });
      return { ok: true as const, deleted: true as const, scheduleId };
    }),
});

export const scheduleUseCases = [
  listSchedules,
  createSchedule,
  triggerSchedule,
  getSchedule,
  updateSchedule,
  deleteSchedule,
] as const;
