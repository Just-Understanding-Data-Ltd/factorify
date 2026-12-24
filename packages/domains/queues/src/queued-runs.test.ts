import { describe, expect, it } from "vitest";
import { factoryRuns } from "@domains/factory-runs/schema";
import { rowBuilder } from "@factorify/testing";
import { openTestDb } from "@factorify/testing/testing";
import { queuedRuns } from "./queued-runs";
import { queues } from "./schema";

const AT = "2026-06-01T12:00:00.000Z";
const ARTICLE = '{"workflow":{"name":"article","version":2}}';

const aRun = rowBuilder(factoryRuns);

const setup = () => {
  const { db } = openTestDb(queues, factoryRuns);
  for (const [id, status] of [["a", "active"], ["b", "active"], ["paused", "paused"], ["draining", "draining"]] as const) {
    db.insert(queues).values({ id, status, updated_at: AT }).run();
  }
  const add = (id: string, over: Parameters<typeof aRun>[0] = {}) =>
    db.insert(factoryRuns).values(aRun({ id, queue_id: "a", manifest_json: ARTICLE, created_at: AT, ...over })).run();
  return { db, add, ids: (at = AT) => [...queuedRuns(db, at)].map(({ id }) => id) };
};

describe("the runs in line", () => {
  // @spec INV-DISPATCH-068
  it("go by priority over all active queues, then by age, and those of one moment in the order they came", () => {
    const { add, ids } = setup();
    expect(ids()).toEqual([]);
    const early = "2026-06-01T09:00:00.000Z";
    add("z-normal");
    add("odd", { priority: "whatever", created_at: early });
    add("low", { priority: "low" });
    add("a-normal", { queue_id: "b" });
    add("old-normal", { queue_id: "b", created_at: early });
    add("high", { priority: "high", queue_id: "b" });
    expect(ids()).toEqual(["high", "old-normal", "z-normal", "a-normal", "odd", "low"]);
  });

  // @spec INV-DISPATCH-009
  it("are due, from the very moment on", () => {
    const { add, ids } = setup();
    add("due", { not_before: AT });
    add("later", { not_before: "2026-06-01T12:00:00.001Z" });
    expect(ids()).toEqual(["due"]);
    expect(ids("9999-12-31T23:59:59.999Z")).toEqual(["due", "later"]);
  });

  it("are queued, on an active queue that is there, and name a workflow with its version", () => {
    const { db, add, ids } = setup();
    add("ok", { attempts: 2, current_stage: "render", required_capabilities: '["gpu"]' });
    add("running", { status: "running" });
    for (const queue_id of ["paused", "draining", "gone"]) add(queue_id, { queue_id });
    for (const [index, manifest_json] of ["{}", '{"workflow":null}', '{"workflow":{"name":"article"}}', '{"workflow":{"version":1}}'].entries()) {
      add(`no-workflow-${index}`, { manifest_json });
    }
    expect(ids()).toEqual(["ok"]);
    expect([...queuedRuns(db, AT)]).toEqual([
      { id: "ok", root_run_id: null, queue_id: "a", current_stage: "render", attempts: 2, workflow_name: "article", workflow_version: 2, required_capabilities: '["gpu"]' },
    ]);
  });

  // @spec INV-DISPATCH-095
  it("are those of factories that run, and of one that is stopped the run that is let through, with what it started", () => {
    const { db, add } = setup();
    add("theirs", { factory_id: "news" });
    add("film-1", { factory_id: "films", root_run_id: "film-1" });
    add("clip-1", { factory_id: "films", root_run_id: "film-1" });
    add("film-2", { factory_id: "films", root_run_id: "film-2" });
    add("older", { factory_id: "films" });
    add("tune", { factory_id: "music", root_run_id: "tune" });
    const inLine = (...stopped: ReadonlyArray<readonly [factoryId: string, butFor: string | null]>) =>
      [...queuedRuns(db, AT, stopped.map(([factoryId, butFor]) => ({ factoryId, butFor })))].map(({ id }) => id);
    expect(inLine(["films", null])).toEqual(["theirs", "tune"]);
    expect(inLine(["films", "film-1"], ["music", null])).toEqual(["theirs", "film-1", "clip-1"]);
    expect(inLine(["other", null])).toHaveLength(6);
  });

  // @spec INV-DISPATCH-102
  it("are only those of the workflows that are asked for, so that a worker does not go through all that it cannot carry out", () => {
    const { db, add } = setup();
    add("broken", { manifest_json: '{"workflow":{"name":"article","version":"two"}}' });
    add("older", { manifest_json: '{"workflow":{"name":"article","version":1}}' });
    add("mine");
    expect([...queuedRuns(db, AT, [], ["article@2", "film@1"])].map(({ id }) => id)).toEqual(["mine"]);
    expect([...queuedRuns(db, AT, [], [])]).toEqual([]);
  });

  it("are read one by one, so that a broken one behind the first does not hold it up", () => {
    const { db, add } = setup();
    add("first", { priority: "high" });
    add("broken", { manifest_json: '{"workflow":{"name":"article","version":"two"}}' });
    const line = queuedRuns(db, AT);
    expect(line.next().value).toMatchObject({ id: "first" });
    expect(() => line.next()).toThrow();
  });
});
