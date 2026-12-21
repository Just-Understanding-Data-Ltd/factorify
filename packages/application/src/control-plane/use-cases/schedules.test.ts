import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { decodeUseCaseInput } from "../use-case";
import { controlPlaneUseCases } from "./index";
import { createSchedule, deleteSchedule, getSchedule, listSchedules, updateSchedule } from "./schedules";
import { openUseCaseTestDeps } from "./testing";

// The use cases run straight against an in-memory database: no HTTP server, no ports.
const setup = async () => {
  const { db, deps, events } = await Effect.runPromise(openUseCaseTestDeps());
  return { db, deps, events };
};

describe("schedule use cases", () => {
  it("creates, reads, pauses and deletes a schedule, auditing each change", async () => {
    const { db, deps, events } = await setup();
    const created = await Effect.runPromise(
      createSchedule.run(deps, { name: "Nightly", factoryId: "example-editorial", cronExpr: "0 3 * * *" }),
    );
    const scheduleId = created.schedule.id;

    const read = await Effect.runPromise(getSchedule.run(deps, { scheduleId }));
    expect(read.schedule.name).toBe("Nightly");

    const paused = await Effect.runPromise(updateSchedule.run(deps, { scheduleId, status: "paused" }));
    expect(paused.schedule.status).toBe("paused");

    const listed = await Effect.runPromise(listSchedules.run(deps, {}));
    expect(listed.schedules.map((s) => s.id)).toEqual([scheduleId]);
    expect(listed.presets.length).toBeGreaterThan(0);

    await Effect.runPromise(deleteSchedule.run(deps, { scheduleId }));
    const audit = db.raw
      .prepare(`SELECT action FROM audit_log WHERE resource_id = ? ORDER BY rowid`)
      .all(scheduleId)
      .map((row) => String(row["action"]));
    expect(audit).toEqual(["schedule.created", "schedule.updated", "schedule.deleted"]);
    expect(events.filter((e) => e.type === "schedule.updated").map((e) => e.payload["action"])).toEqual([
      "created",
      "updated",
      "deleted",
    ]);
    db.raw.close();
  });

  it("answers not_found for a schedule that does not exist", async () => {
    const { db, deps } = await setup();
    const exit = await Effect.runPromiseExit(deleteSchedule.run(deps, { scheduleId: "missing" }));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("not_found");
    db.raw.close();
  });

  it("rejects input that does not match the use case's schema before running it", async () => {
    const exit = await Effect.runPromiseExit(
      decodeUseCaseInput(createSchedule.id, createSchedule.input, { name: "No cron", factoryId: "example-editorial" }),
    );
    expect(JSON.stringify(exit)).toContain("bad_request");
    expect(JSON.stringify(exit)).toContain("schedules.create");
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
