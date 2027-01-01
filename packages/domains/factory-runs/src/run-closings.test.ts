import { eq } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { describe, expect, it } from "vitest";
import { insertQueuedRootRun } from "./control-plane-runs";
import { transitionRun } from "./run-state-machine";
import { TERMINAL_RUN_STATUSES, type RunStatus } from "./run-status";
import { runClosings } from "./schema";
import { openDurableWorkflowDb, seedRun } from "./testing";

const move = (db: ControlPlaneSqlite, runId: string, [from, to]: readonly [RunStatus, RunStatus], at: string, kind: "release" | "reset" = "release") =>
  expect(transitionRun(db, { runId, from: [from], to, kind, actor: "test", at }).ok, `${from} -> ${to}`).toBe(true);
const closingsOf = (db: ControlPlaneSqlite, runId: string) => db.select().from(runClosings).where(eq(runClosings.run_id, runId)).orderBy(runClosings.closing).all();

const open = () => {
  const opened = openDurableWorkflowDb();
  opened.raw.exec(`INSERT INTO rubrics (id, version, pass_threshold) VALUES ('rb', '3', 72.5);
    INSERT INTO factories (id, default_rubric_id, workflow_name, workflow_version, unit_name) VALUES ('f1', 'rb', 'article', 1, 'article'), ('plain', 'gone', 'article', 1, NULL)`);
  return opened;
};

/** A new run of a factory, as every creator makes one. */
const create = (db: ControlPlaneSqlite, id: string, factoryId: string) =>
  insertQueuedRootRun(db, { id, factoryId, queueId: "default", armId: "default", title: id, inputSha256: id, priority: "normal", manifestJson: "{}", createdAt: "then" });

describe("what is kept each time a run ends", () => {
  // @spec INV-DUR-074
  it("is one record for every way to end, and none for a move that ends nothing", () => {
    for (const to of TERMINAL_RUN_STATUSES) {
      const { raw, db } = open();
      const from = to === "rejected" ? "waiting-human-review" : "running";
      seedRun(raw, { id: "r", status: from });
      if (to !== "rejected") {
        move(db, "r", ["running", "queued"], "T1");
        move(db, "r", ["queued", "running"], "T2");
      }
      expect(closingsOf(db, "r")).toEqual([]);
      move(db, "r", [from, to], "T3");
      expect(closingsOf(db, "r"), to).toMatchObject([{ id: "cls_r_1", closing: 1, status: to, closed_at: "T3", units: to === "passed" ? 1 : 0 }]);
    }
  });

  // @spec INV-DUR-074
  it("is one more record when a run that was reopened ends again, and leaves the first as it was", () => {
    const { db } = open();
    create(db, "r", "f1");
    move(db, "r", ["queued", "running"], "T1");
    move(db, "r", ["running", "passed"], "T2");
    const [first] = closingsOf(db, "r");
    move(db, "r", ["passed", "queued"], "T3", "reset");
    move(db, "r", ["queued", "running"], "T4");
    move(db, "r", ["running", "failed"], "T5");
    expect(closingsOf(db, "r")).toEqual([first, { ...first, id: "cls_r_2", closing: 2, status: "failed", closed_at: "T5", approved_by: null, units: 0 }]);
  });

  // @spec INV-DUR-074
  it("says what the run was held to, whatever its factory was changed to since, and what the factory calls one", () => {
    const { raw, db } = open();
    create(db, "judged", "f1");
    create(db, "unjudged", "plain");
    // As a run of before this was kept with it.
    seedRun(raw, { id: "older" });
    raw.exec(`UPDATE rubrics SET version = '4', pass_threshold = 90; UPDATE factories SET unit_name = 'page' WHERE id = 'f1'`);
    for (const id of ["judged", "unjudged"]) move(db, id, ["queued", "running"], "T1");
    for (const id of ["judged", "unjudged", "older"]) move(db, id, ["running", "passed"], "T2");
    expect(closingsOf(db, "judged")).toMatchObject([{ rubric_id: "rb", rubric_version: "3", pass_mark: 72.5, unit_name: "page", units: 1 }]);
    expect(closingsOf(db, "unjudged")).toMatchObject([{ rubric_id: null, rubric_version: null, pass_mark: 85, unit_name: null, units: null }]);
    expect(closingsOf(db, "older")).toMatchObject([{ rubric_id: null, rubric_version: null, pass_mark: 90, unit_name: "page", units: 1 }]);
  });
});
