import { describe, expect, it } from "vitest";
import { failureOf, run } from "@tx-agent-kit/testing/testing";
import { decodeUseCaseInput } from "../use-case";
import { controlPlaneUseCases } from "./index";
import { createSchedule, deleteSchedule, getSchedule, listSchedules, updateSchedule } from "./schedules";
import { openUseCaseTestDeps } from "./testing";

const setup = () => run(openUseCaseTestDeps());

describe("schedule use cases", () => {
  it("creates, reads, pauses and deletes a schedule, auditing each change", async () => {
    const { db, deps, events, auditFor } = await setup();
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
    db.raw.close();
  });

  it("answers not_found for a schedule that does not exist", async () => {
    const { db, deps } = await setup();
    expect((await failureOf(deleteSchedule.run(deps, { scheduleId: "missing" }))).code).toBe("not_found");
    db.raw.close();
  });

  it("rejects input that does not match the use case's schema before running it", async () => {
    const refused = await failureOf(
      decodeUseCaseInput(createSchedule.id, createSchedule.input, { name: "No cron", factoryId: "example-editorial" }),
    );
    expect(refused.code).toBe("bad_request");
    expect(refused.message).toContain("schedules.create");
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
