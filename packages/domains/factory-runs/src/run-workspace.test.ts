/** The workspace of a run: what a list that asks for one shows, and which workspaces there are. */
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SUPERVISOR_FACTORY_ID } from "./built-in";
import { makeDurableWorkflow } from "./durable-workflow";
import { makeRunList, RUN_BUCKETS } from "./run-list";
import { makeRunReviews } from "./run-reviews";
import { inWorkspace, workspaceRefusal } from "./run-workspace";
import { factoryEvents, factoryRuns } from "./schema";
import { createFactoryEventsFactory, holdAtReview, insertRuns, openDurableWorkflowDb, type RunRow } from "./testing";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 21, 10, minute)).toISOString();

/**
 * Three runs each of the workspaces `north` and `south` and of none: one that waits for a person, one that passed and
 * that nobody has judged, and one that is under way. Each is named after its workspace and how it stands.
 */
const setup = (...more: ReadonlyArray<RunRow>) => {
  const { db, raw } = openDurableWorkflowDb();
  const places = [["north", "north"], ["south", "south"], ["none", null]] as const;
  places.forEach(([name, workspace_id], index) => {
    insertRuns(
      db,
      { id: `${name}-waits`, workspace_id, status: "running", created_at: at(index * 10 + 1) },
      { id: `${name}-passed`, workspace_id, status: "passed", created_at: at(index * 10 + 2) },
      { id: `${name}-runs`, workspace_id, status: "running", created_at: at(index * 10 + 3) },
    );
    holdAtReview(db, { runId: `${name}-waits`, gateId: "look", at: at(index * 10 + 4) });
    db.insert(factoryEvents).values(createFactoryEventsFactory({ event_type: "run_passed", occurred_at: at(index * 10 + 5), source: "control-plane", run_id: `${name}-passed`, factory_id: "f1", payload_json: "{}" })).run();
  });
  insertRuns(db, ...more);
  const list = makeRunList(db);
  const ids = (filter: Parameters<typeof list.page>[0]) => Effect.map(list.page(filter), ({ runs, totalCount }) => ({ ids: runs.map(({ id }) => id).sort(), totalCount }));
  return { db, raw, list, ids, workflow: makeDurableWorkflow(db), reviews: makeRunReviews(db) };
};

describe("a list that asks for a workspace", () => {
  // @spec INV-DISPATCH-119
  it.effect("has the runs of that one, none of another and none of a run that belongs to none, in every bucket", () => Effect.gen(function* () {
    const { ids } = setup();
    expect(yield* ids({ workspaceId: "north", limit: 50 })).toEqual({ ids: ["north-passed", "north-runs", "north-waits"], totalCount: 3 });
    expect(yield* ids({ workspaceId: "north", bucket: "human-approval", limit: 50 })).toEqual({ ids: ["north-waits"], totalCount: 1 });
    expect(yield* ids({ workspaceId: "north", bucket: "unjudged", limit: 50 })).toEqual({ ids: ["north-passed"], totalCount: 1 });
    expect(yield* ids({ workspaceId: "south", bucket: "in-flight", limit: 50 })).toEqual({ ids: ["south-runs"], totalCount: 1 });
    for (const bucket of RUN_BUCKETS) {
      const found = yield* ids({ workspaceId: "south", bucket, limit: 50 });
      expect(found.ids.filter((id) => !id.startsWith("south-")), bucket).toEqual([]);
      expect(yield* ids({ workspaceId: "nobody", bucket, limit: 50 }), bucket).toEqual({ ids: [], totalCount: 0 });
    }
    // Without one, every run is there.
    expect((yield* ids({ limit: 50 })).totalCount).toBe(9);
    expect((yield* ids({ bucket: "human-approval", limit: 50 })).ids).toEqual(["none-waits", "north-waits", "south-waits"]);
  }));

  // @spec INV-DISPATCH-119
  it.effect("counts, begins and adds up only what is of that workspace", () => Effect.gen(function* () {
    const { list } = setup();
    const { bucketCounts } = yield* list.analytics("north");
    expect(bucketCounts).toMatchObject({ all: 3, "human-approval": 1, unjudged: 1, "in-flight": 1, passed: 1 });
    expect((yield* list.analytics()).bucketCounts).toMatchObject({ all: 9, "human-approval": 3, unjudged: 3 });
    expect((yield* list.analytics("nobody")).bucketCounts).toMatchObject({ all: 0, "human-approval": 0 });
    expect([yield* list.firstRunAt(), yield* list.firstRunAt("south"), yield* list.firstRunAt("nobody")]).toEqual([at(1), at(11), null]);
    const passed = (workspaceId?: string) => Effect.map(list.outcomes(at(0), at(59), workspaceId), (factories) => factories.map(({ passed }) => passed));
    expect([yield* passed(), yield* passed("north"), yield* passed("south"), yield* passed("nobody")]).toEqual([[3], [1], [1], []]);
    // The run of south passed at a quarter past, which the first ten minutes do not hold.
    expect(yield* Effect.map(list.outcomes(at(0), at(10), "south"), (factories) => factories.length)).toBe(0);
  }));

  // @spec INV-DISPATCH-119
  it.effect("has only the reviews of that workspace that wait, each with the workspace of its run", () => Effect.gen(function* () {
    const { db, reviews, workflow } = setup();
    for (const name of ["north", "south", "none"]) db.update(factoryRuns).set({ status: "waiting-human-review" }).where(inWorkspace(name === "none" ? null : name)).run();
    const gates = (workspaceId?: string) => Effect.map(workflow.listPendingApprovals(undefined, workspaceId), (found) => found.map(({ run_id, workspace_id }) => [run_id, workspace_id]));
    expect(yield* gates()).toEqual([["north-waits", "north"], ["south-waits", "south"], ["none-waits", null]]);
    expect(yield* gates("south")).toEqual([["south-waits", "south"]]);
    expect(yield* gates("nobody")).toEqual([]);
    const waiting = (asked?: Parameters<typeof reviews.waiting>[0]) => Effect.map(reviews.waiting(asked), (found) => found.map(({ runId, workspaceId }) => [runId, workspaceId]));
    expect(yield* waiting()).toEqual([["north-waits", "north"], ["south-waits", "south"], ["none-waits", null]]);
    expect(yield* waiting({ workspaceId: "north" })).toEqual([["north-waits", "north"]]);
    expect(yield* waiting({ workspaceId: "north", factoryId: "f2" })).toEqual([]);
    expect(yield* waiting({ workspaceId: "nobody" })).toEqual([]);
  }));
});

describe("the workspaces", () => {
  it.effect("are those that a run belongs to, the one of the newest run first, each with how many runs it has and how many wait", () => Effect.gen(function* () {
    const { list } = setup({ id: "ours", workspace_id: "inside", factory_id: SUPERVISOR_FACTORY_ID });
    expect(yield* list.workspaces(10)).toEqual({
      workspaces: [
        { workspaceId: "south", runs: 3, open: 2, waitingForPerson: 1, unjudged: 1, lastRunAt: at(13) },
        { workspaceId: "north", runs: 3, open: 2, waitingForPerson: 1, unjudged: 1, lastRunAt: at(3) },
      ],
      totalCount: 2,
      runsWithoutWorkspace: 3,
    });
    // No more than are asked for, and still how many there are.
    expect(yield* list.workspaces(1)).toMatchObject({ workspaces: [{ workspaceId: "south" }], totalCount: 2 });
  }));

  it.effect("are none where no run was put in one", () => Effect.gen(function* () {
    const { db } = openDurableWorkflowDb();
    insertRuns(db, { id: "r1" });
    expect(yield* makeRunList(db).workspaces(10)).toEqual({ workspaces: [], totalCount: 0, runsWithoutWorkspace: 1 });
  }));

  it("are named with letters, digits and a few signs, in no more than 128 of them", () => {
    for (const name of ["acme", "team:42", "org_1.project-2", "user@example.com", "a".repeat(128)]) expect(workspaceRefusal(name), name).toBeUndefined();
    expect([workspaceRefusal(undefined), workspaceRefusal(null)]).toEqual([undefined, undefined]);
    for (const name of ["", "two words", "a/b", "a".repeat(129), "naïve"]) expect(workspaceRefusal(name), name).toMatch(/cannot name a workspace: use 1 to 128 letters, digits and \. _ - : @$/);
  });
});
