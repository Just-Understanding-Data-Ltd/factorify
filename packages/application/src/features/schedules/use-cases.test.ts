import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { decodeUseCaseInput } from "../../platform/use-case";
import { controlPlaneUseCases } from "../../use-cases";
import { createSchedule, deleteSchedule, getSchedule, listSchedules, updateSchedule } from "./use-cases";
import { openUseCaseTestDeps } from "../../platform/testing";

const setup = () => openUseCaseTestDeps();

describe("schedule use cases", () => {
  it.effect("creates, reads, pauses and deletes a schedule, auditing each change", () => Effect.gen(function* () {
    const { deps, events, auditFor } = yield* setup();
    const created = yield* createSchedule.run(deps, { name: "Nightly", factoryId: "example-editorial", cronExpr: "0 3 * * *" });
    const scheduleId = created.schedule.id;

    const read = yield* getSchedule.run(deps, { scheduleId });
    expect(read.schedule.name).toBe("Nightly");

    const paused = yield* updateSchedule.run(deps, { scheduleId, status: "paused" });
    expect(paused.schedule.status).toBe("paused");

    const listed = yield* listSchedules.run(deps, {});
    expect(listed.schedules.map((s) => s.id)).toEqual([scheduleId]);
    expect(listed.presets.length).toBeGreaterThan(0);

    yield* deleteSchedule.run(deps, { scheduleId });
    expect(auditFor(scheduleId)).toEqual(["schedule.created", "schedule.updated", "schedule.deleted"]);
    expect(events.filter((e) => e.type === "schedule.updated").map((e) => e.payload["action"])).toEqual([
      "created",
      "updated",
      "deleted",
    ]);
  }));

  it.effect("answers not_found for a schedule that does not exist", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    expect((yield* Effect.flip(deleteSchedule.run(deps, { scheduleId: "missing" }))).code).toBe("not_found");
  }));

  it.effect("rejects input that does not match the use case's schema before running it", () => Effect.gen(function* () {
    const refused = yield* Effect.flip(decodeUseCaseInput(createSchedule.id, createSchedule.input, { name: "No cron", factoryId: "example-editorial" }));
    expect(refused.code).toBe("bad_request");
    expect(refused.message).toContain("schedules.create");
  }));

  it.effect("refuses a number of runs that it would have to change, and takes one that it keeps", () => Effect.gen(function* () {
    const batch = (batchSize: number) => decodeUseCaseInput(updateSchedule.id, updateSchedule.input, { scheduleId: "sch_1", batchSize });
    for (const batchSize of [0, -1, 51]) {
      expect((yield* Effect.flip(batch(batchSize))).message, String(batchSize)).toContain("Expected a whole number from 1 to 50");
    }
    expect((yield* Effect.flip(batch(2.5))).message).toContain("an integer");
    for (const batchSize of [1, 50]) expect(yield* batch(batchSize)).toMatchObject({ batchSize });
  }));
});

describe("control-plane use case registry", () => {
  it("gives every use case a unique id and a unique HTTP route", () => {
    const ids = controlPlaneUseCases.map((u) => u.id);
    expect(new Set(ids).size).toBe(ids.length);
    const routes = controlPlaneUseCases.map((u) => `${u.http.method} ${u.http.path}`);
    expect(new Set(routes).size).toBe(routes.length);
    for (const u of controlPlaneUseCases) {
      expect(u.id).toMatch(/^[a-z][a-zA-Z]*\.[a-z][a-zA-Z]*$/);
      expect(u.summary.length).toBeGreaterThan(10);
    }
  });
});
