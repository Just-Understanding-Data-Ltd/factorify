import { Schema } from "effect";
import { CronPresetSchema, ScheduleCreateInputSchema, ScheduleFiringSchema, ScheduleUpdateInputSchema, WorkflowScheduleViewSchema } from "@domains/factories/api";
import { contract, DELETE, SPENDS, WORKSPACE_SPENT } from "../../platform/contract";

const ScheduleIdInput = Schema.Struct({ scheduleId: Schema.String });
const SavedSchedule = Schema.Struct({ ok: Schema.Literal(true), schedule: WorkflowScheduleViewSchema });

export const listSchedules = contract({
  id: "schedules.list",
  summary: "List every schedule with its next times, and the cron presets the editor offers.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/schedules" },
  input: Schema.Struct({}),
  output: Schema.Struct({ schedules: Schema.Array(WorkflowScheduleViewSchema), presets: Schema.Array(CronPresetSchema) }),
});

export const createSchedule = contract({
  id: "schedules.create",
  summary: "Create a schedule that enqueues runs for a factory on a cron expression.",
  details: "`overlapPolicy` says what happens when earlier runs of it are still open: skip this time (the default), allow both, buffer_one to start once they have ended, or cancel_other to cancel them first. `payloadJson` is the input of each run, and also changes settings of its arm. One that the factory cannot take is refused: factories.get says what it takes.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/schedules", successStatus: 201 },
  input: ScheduleCreateInputSchema,
  output: SavedSchedule,
  effects: SPENDS,
});

export const triggerSchedule = contract({
  id: "schedules.trigger",
  summary: "Fire a schedule now, outside its cron times and whatever its overlap policy says.",
  details: "Runs still under way are neither waited for nor cancelled. The next cron time stays as it is.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/schedules/:scheduleId/trigger", otherStatuses: { 402: WORKSPACE_SPENT } },
  input: ScheduleIdInput,
  output: Schema.Struct({ ok: Schema.Literal(true), ...ScheduleFiringSchema.fields }),
  effects: SPENDS,
});

export const getSchedule = contract({
  id: "schedules.get",
  summary: "Read one schedule.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/schedules/:scheduleId" },
  input: ScheduleIdInput,
  output: Schema.Struct({ schedule: WorkflowScheduleViewSchema }),
});

export const updateSchedule = contract({
  id: "schedules.update",
  summary: "Change a schedule's cron, timezone, target, payload or status (pause and resume).",
  details: "Another factory lets go of a pinned arm, unless `armId` names a new one. `payloadJson` is checked as in schedules.create.",
  auth: "tailscale-operator",
  http: { method: "PATCH", path: "/v1/schedules/:scheduleId" },
  input: Schema.Struct({ ...ScheduleUpdateInputSchema.fields, ...ScheduleIdInput.fields }),
  output: SavedSchedule,
  effects: SPENDS,
});

export const deleteSchedule = contract({
  id: "schedules.delete",
  summary: "Delete a schedule. Runs it already created are kept.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/schedules/:scheduleId" },
  input: ScheduleIdInput,
  output: Schema.Struct({ ok: Schema.Literal(true), deleted: Schema.Literal(true), scheduleId: Schema.String }),
  effects: DELETE,
});

export const contracts = [listSchedules, createSchedule, triggerSchedule, getSchedule, updateSchedule, deleteSchedule] as const;
