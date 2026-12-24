/**
 * Schedules: cron-driven run creation. An operator creates, edits, pauses, triggers and deletes
 * schedules; every change is audited, instrumented and announced on the event bus.
 */
import { Effect } from "effect";
import { CRON_PRESETS } from "@domains/factories";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

const notFound = (scheduleId: string) =>
  refuse("not_found", `Schedule "${scheduleId}" not found`);

type SaveDeps = Pick<ControlPlaneDeps, "schedules" | "auditLog" | "instrumentation" | "bus">;
type Schedule = Effect.Success<ReturnType<SaveDeps["schedules"]["createSchedule"]>>;
type EventPayload = Parameters<SaveDeps["instrumentation"]["emit"]>[0]["payload"];

/** Audit, instrument and announce a schedule that an operator made or edited. */
const saved = (deps: SaveDeps, action: "created" | "updated", { id: scheduleId, factory_id: factoryId, status }: Schedule, detail: object, payload: EventPayload) =>
  Effect.gen(function* () {
    yield* deps.auditLog.record({ actor: "operator", action: `schedule.${action}`, resourceType: "schedule", resourceId: scheduleId, detail });
    yield* deps.instrumentation.emit({ eventType: `schedule_${action}`, actor: "operator", factoryId, payload: { scheduleId, ...payload } });
    deps.bus.emit("schedule.updated", { scheduleId, status, action });
  });

export const listSchedules = useCase({
  ...contract.listSchedules,
  deps: ["schedules"],
  run: (deps) => deps.schedules.listSchedules().pipe(Effect.map((schedules) => ({ schedules, presets: CRON_PRESETS }))),
});

export const createSchedule = useCase({
  ...contract.createSchedule,
  deps: ["schedules", "auditLog", "instrumentation", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const schedule = yield* deps.schedules.createSchedule(input);
      const { name, factory_id: factoryId, cron_expr: cronExpr, timezone, next_run_at: nextRunAt } = schedule;
      yield* saved(deps, "created", schedule, { name, factoryId, cronExpr, timezone }, { cronExpr, timezone, nextRunAt });
      return { ok: true as const, schedule };
    }),
});

export const triggerSchedule = useCase({
  ...contract.triggerSchedule,
  deps: ["schedules", "auditLog", "instrumentation", "bus"],
  run: (deps, { scheduleId }) =>
    Effect.gen(function* () {
      const { events, ...result } = yield* deps.schedules.triggerScheduleNow(scheduleId);
      // Committed with the firing; a manual trigger bypasses the overlap policy, so this is empty today.
      for (const event of events) deps.instrumentation.announce(event);
      yield* deps.auditLog.record({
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
      const schedule = yield* deps.schedules.getSchedule(scheduleId);
      if (!schedule) return yield* notFound(scheduleId);
      return { schedule };
    }),
});

export const updateSchedule = useCase({
  ...contract.updateSchedule,
  deps: ["schedules", "auditLog", "instrumentation", "bus"],
  run: (deps, { scheduleId, ...changes }) =>
    Effect.gen(function* () {
      const schedule = yield* deps.schedules.updateSchedule(scheduleId, changes);
      const { status, cron_expr: cronExpr, timezone, next_run_at: nextRunAt } = schedule;
      yield* saved(deps, "updated", schedule, { status, cronExpr, timezone }, { status, nextRunAt });
      return { ok: true as const, schedule };
    }),
});

export const deleteSchedule = useCase({
  ...contract.deleteSchedule,
  deps: ["schedules", "auditLog", "instrumentation", "bus"],
  run: (deps, { scheduleId }) =>
    Effect.gen(function* () {
      const deleted = yield* deps.schedules.deleteSchedule(scheduleId);
      if (!deleted) return yield* notFound(scheduleId);
      yield* deps.auditLog.record({ actor: "operator", action: "schedule.deleted", resourceType: "schedule", resourceId: scheduleId });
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
