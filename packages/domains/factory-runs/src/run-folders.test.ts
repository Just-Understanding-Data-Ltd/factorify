import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { foldersThatMayGo, restingRuns } from "./run-folders";
import { TERMINAL_RUN_STATUSES } from "./run-status";
import { insertRuns, openDurableWorkflowDb } from "./testing";

const NOW = new Date("2026-03-01T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

describe("the working folders of runs that rest", () => {
  // @spec INV-WF-172
  it.effect("names only runs that are over or wait for a person and that no worker holds", () => Effect.gen(function* () {
    const { db: orm } = openDurableWorkflowDb();
    insertRuns(
      orm,
      ...TERMINAL_RUN_STATUSES.map((status) => ({ id: `run_${status}`, status, updated_at: minutesAgo(5) })),
      { id: "run_waiting", status: "waiting-human-review", updated_at: minutesAgo(90) },
      { id: "run_running", status: "running", leased_by_worker: "w1", updated_at: minutesAgo(90) },
      { id: "run_queued", status: "queued", updated_at: minutesAgo(90) },
      { id: "run_sleeping", status: "sleeping", updated_at: minutesAgo(90) },
      { id: "run_paused", status: "paused", updated_at: minutesAgo(90) },
      // A worker that was told of a rejection still has it for a moment.
      { id: "run_held", status: "failed", leased_by_worker: "w1", updated_at: minutesAgo(90) },
    );
    const resting = yield* restingRuns(orm, ["run_waiting", "run_running", "run_queued", "run_sleeping", "run_paused", "run_held", "run_of_another_database", ...TERMINAL_RUN_STATUSES.map((status) => `run_${status}`)]);
    expect(resting.map(({ id, isOver }) => [id, isOver]).sort()).toEqual([...TERMINAL_RUN_STATUSES.map((status) => [`run_${status}`, true]), ["run_waiting", false]].sort());
    expect(resting.find(({ id }) => id === "run_waiting")?.since).toBe(minutesAgo(90));
  }));

  it.effect("asks about very many folders in parts", () => Effect.gen(function* () {
    const { db: orm } = openDurableWorkflowDb();
    const ids = Array.from({ length: 1200 }, (_, n) => `run_${n}`);
    insertRuns(orm, ...ids.map((id) => ({ id, status: "passed", updated_at: minutesAgo(1) })));
    expect((yield* restingRuns(orm, ids)).length).toBe(1200);
  }));

  // @spec INV-WF-172
  it("lets the folder of a run that is over go after its minutes, and before that only to make room", () => {
    const resting = [
      { id: "ended_long_ago", isOver: true, since: minutesAgo(61) },
      { id: "ended_just_now", isOver: true, since: minutesAgo(2) },
    ];
    expect(foldersThatMayGo(resting, { minutesAfterEnd: 60, minutesWhileWaiting: 0 }, NOW)).toEqual({ due: ["ended_long_ago"], toMakeRoom: ["ended_just_now"] });
    // Left to the days in which nothing touched it, but not when the disk is nearly full.
    expect(foldersThatMayGo(resting, { minutesAfterEnd: 0, minutesWhileWaiting: 0 }, NOW)).toEqual({ due: [], toMakeRoom: ["ended_long_ago", "ended_just_now"] });
  });

  // @spec INV-WF-174
  it("keeps the folder of a run that waits for a person unless the settings say that its steps can do without", () => {
    const resting = [
      { id: "waits_long", isOver: false, since: minutesAgo(600) },
      { id: "waits_since_now", isOver: false, since: minutesAgo(3) },
    ];
    expect(foldersThatMayGo(resting, { minutesAfterEnd: 60, minutesWhileWaiting: 0 }, NOW)).toEqual({ due: [], toMakeRoom: [] });
    expect(foldersThatMayGo(resting, { minutesAfterEnd: 60, minutesWhileWaiting: 30 }, NOW)).toEqual({ due: ["waits_long"], toMakeRoom: ["waits_since_now"] });
  });

  it("makes room with the folder that rested longest first", () => {
    const resting = [
      { id: "third", isOver: true, since: minutesAgo(1) },
      { id: "first", isOver: false, since: minutesAgo(9) },
      { id: "second", isOver: true, since: minutesAgo(5) },
    ];
    expect(foldersThatMayGo(resting, { minutesAfterEnd: 60, minutesWhileWaiting: 60 }, NOW).toMakeRoom).toEqual(["first", "second", "third"]);
  });
});
