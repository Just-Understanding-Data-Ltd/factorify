import { describe, expect, it } from "vitest";
import { failureOf, run } from "@factorify/testing/testing";
import { decodeUseCaseInput } from "../../platform/use-case";
import { controlPlaneUseCases } from "../../use-cases";
import { createSchedule, deleteSchedule, getSchedule, listSchedules, updateSchedule } from "./use-cases";
import { openUseCaseTestDeps } from "../../platform/testing";

const setup = () => run(openUseCaseTestDeps());

describe("schedule use cases", () => {
  it("creates, reads, pauses and deletes a schedule, auditing each change", async () => {
    const { deps, events, auditFor } = await setup();
    const created = await run(
      createSchedule.run(deps, { name: "Nightly", factoryId: "example-editorial", cronExpr: "0 3 * * *" }),
    );
    const scheduleId = created.schedule.id;

    const read = await run(getSchedule.run(deps, { scheduleId }));
    expect(read.schedule.name).toBe("Nightly");

    const paused = await run(updateSchedule.run(deps, { scheduleId, status: "paused" }));
    expect(paused.schedule.status).toBe("paused");

    const listed = await run(listSchedules.run(deps, {}));
    expect(listed.schedules.map((s) => s.id)).toEqual([scheduleId]);
    expect(listed.presets.length).toBeGreaterThan(0);

    await run(deleteSchedule.run(deps, { scheduleId }));
    expect(auditFor(scheduleId)).toEqual(["schedule.created", "schedule.updated", "schedule.deleted"]);
    expect(events.filter((e) => e.type === "schedule.updated").map((e) => e.payload["action"])).toEqual([
      "created",
      "updated",
      "deleted",
    ]);
  });

  it("answers not_found for a schedule that does not exist", async () => {
    const { deps } = await setup();
    expect((await failureOf(deleteSchedule.run(deps, { scheduleId: "missing" }))).code).toBe("not_found");
  });

  it("rejects input that does not match the use case's schema before running it", async () => {
    const refused = await failureOf(
      decodeUseCaseInput(createSchedule.id, createSchedule.input, { name: "No cron", factoryId: "example-editorial" }),
    );
    expect(refused.code).toBe("bad_request");
    expect(refused.message).toContain("schedules.create");
  });

  it("refuses a number of runs that it would have to change, and takes one that it keeps", async () => {
    const batch = (batchSize: number) => decodeUseCaseInput(updateSchedule.id, updateSchedule.input, { scheduleId: "sch_1", batchSize });
    for (const batchSize of [0, -1, 51]) {
      expect(await failureOf(batch(batchSize)), String(batchSize)).toMatchObject({ code: "bad_request", message: expect.stringContaining("from 1 to 50") });
    }
    expect((await failureOf(batch(2.5))).message).toContain("an integer");
    for (const batchSize of [1, 50]) expect(await run(batch(batchSize))).toMatchObject({ batchSize });
  });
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
