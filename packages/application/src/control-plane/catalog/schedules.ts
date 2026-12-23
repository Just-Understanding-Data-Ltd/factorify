import { Schema } from "effect";
import { ScheduleCreateInputSchema } from "../schemas";
import { ScheduleUpdateInputSchema } from "../schemas-execution";
import { contract, DELETE, SPENDS } from "./contract";

const ScheduleIdInput = Schema.Struct({ scheduleId: Schema.String });

export const listSchedules = contract({
  id: "schedules.list",
  summary: "List every schedule, with the cron presets the editor offers.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/schedules" },
  input: Schema.Struct({}),
});

export const createSchedule = contract({
  id: "schedules.create",
  summary: "Create a schedule that enqueues runs for a factory on a cron expression.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/schedules", successStatus: 201 },
  input: ScheduleCreateInputSchema,
  effects: SPENDS,
});

export const triggerSchedule = contract({
  id: "schedules.trigger",
  summary: "Fire a schedule now, outside its cron times, honouring its overlap policy.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/schedules/:scheduleId/trigger" },
  input: ScheduleIdInput,
  effects: SPENDS,
});

export const getSchedule = contract({
  id: "schedules.get",
  summary: "Read one schedule.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/schedules/:scheduleId" },
  input: ScheduleIdInput,
});

export const updateSchedule = contract({
  id: "schedules.update",
  summary: "Change a schedule's cron, timezone, target, payload or status (pause and resume).",
  auth: "tailscale-operator",
  http: { method: "PATCH", path: "/v1/schedules/:scheduleId" },
  input: Schema.Struct({ ...ScheduleUpdateInputSchema.fields, ...ScheduleIdInput.fields }),
  effects: SPENDS,
});

export const deleteSchedule = contract({
  id: "schedules.delete",
  summary: "Delete a schedule. Runs it already created are kept.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/schedules/:scheduleId" },
  input: ScheduleIdInput,
  effects: DELETE,
});

export const contracts = [listSchedules, createSchedule, triggerSchedule, getSchedule, updateSchedule, deleteSchedule] as const;
