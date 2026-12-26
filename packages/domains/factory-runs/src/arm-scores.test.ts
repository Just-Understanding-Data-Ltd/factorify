import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { compareArmScores } from "./arm-scores";
import { openDurableWorkflowDb, seedRun } from "./testing";

interface Made {
  readonly item: string;
  readonly arm: string;
  readonly score?: number;
  readonly factoryId?: string;
  readonly status?: string;
  readonly version?: string;
  readonly rubric?: string;
  /** The arm that it counts for, when a fallback answered. */
  readonly counted?: string;
}

const setup = (runs: ReadonlyArray<Made>) => {
  const { raw, db } = openDurableWorkflowDb();
  runs.forEach(({ item, arm, score, factoryId = "films", status = "passed", version = "1.0.0", rubric = "1.0.0", counted = null }, n) => {
    const id = `r${n}`;
    seedRun(raw, { id, factoryId, status, ...(score === undefined ? {} : { score }) });
    const manifest = JSON.stringify({ factoryVersion: version, rubric: { id: "look", version: rubric, passMark: 80 } });
    raw.prepare(`UPDATE factory_runs SET arm_id = ?, counted_arm_id = ?, input_sha256 = ?, manifest_json = ? WHERE id = ?`).run(arm, counted, item, manifest, id);
  });
  return db;
};

/** The same items under two arms, with the score that each got. */
const both = (scores: ReadonlyArray<readonly [warm: number, cold: number]>): ReadonlyArray<Made> =>
  scores.flatMap(([warm, cold], n) => [
    { item: `item-${n}`, arm: "warm", score: warm },
    { item: `item-${n}`, arm: "cold", score: cold },
  ]);

it.effect("sets the scores of two arms side by side, item by item", () => Effect.gen(function* () {
  const db = setup([...both([[90, 80], [88, 86], [70, 73], [85, 85]]), { item: "only-warm", arm: "warm", score: 10 }]);
  // Of three that differ, two for one arm say nothing: chance alone gives at least that every time.
  expect(yield* compareArmScores(db)).toEqual([{ factoryId: "films", one: "warm", other: "cold", items: 4, oneBetter: 2, otherBetter: 1, same: 1, meanDifference: 2.25, chance: 1 }]);
}));

it.effect("says how unlikely it is that chance alone has one arm win each time", () => Effect.gen(function* () {
  const [found] = yield* compareArmScores(setup(both(Array.from({ length: 6 }, (): readonly [number, number] => [80, 90]))));
  expect(found).toMatchObject({ one: "cold", other: "warm", items: 6, oneBetter: 6, meanDifference: 10 });
  expect(found?.chance).toBeCloseTo(0.03125, 10);
}));

it.effect("counts an item once for an arm that made it several times, by the mean of its scores", () => Effect.gen(function* () {
  const db = setup([...both([[90, 80]]), { item: "item-0", arm: "warm", score: 60 }]);
  expect(yield* compareArmScores(db)).toMatchObject([{ one: "cold", other: "warm", items: 1, oneBetter: 1, meanDifference: 5 }]);
}));

it.effect("counts what waits for a person and what was too bad to pass, and nothing that is unfinished, stopped or without a score", () => Effect.gen(function* () {
  const made = (item: string, more: Partial<Made>): ReadonlyArray<Made> => [{ item, arm: "warm", score: 90 }, { item, arm: "cold", score: 50, ...more }];
  const db = setup([
    ...made("waits", { status: "waiting-human-review" }),
    ...made("failed", { status: "failed" }),
    ...made("running", { status: "running" }),
    ...made("cancelled", { status: "cancelled" }),
    { item: "no-score", arm: "warm", score: 90 },
    { item: "no-score", arm: "cold" },
  ]);
  expect(yield* compareArmScores(db)).toMatchObject([{ items: 2, oneBetter: 2 }]);
}));

it.effect("compares no scores that were given by different rules, or in different factories", () => Effect.gen(function* () {
  const warm = { item: "tides", arm: "warm", score: 90 };
  const cold = { item: "tides", arm: "cold", score: 80 };
  expect(yield* compareArmScores(setup([warm, { ...cold, version: "2.0.0" }]))).toEqual([]);
  expect(yield* compareArmScores(setup([warm, { ...cold, rubric: "2.0.0" }]))).toEqual([]);
  expect(yield* compareArmScores(setup([warm, { ...cold, factoryId: "songs" }]))).toEqual([]);
}));

it.effect("counts a run in which a fallback answered for the arm that it stands for", () => Effect.gen(function* () {
  const db = setup([{ item: "tides", arm: "warm", score: 90 }, { item: "tides", arm: "warm", counted: "warm-fallback", score: 80 }]);
  expect(yield* compareArmScores(db)).toMatchObject([{ one: "warm", other: "warm-fallback", items: 1 }]);
}));

it.effect("can look at one factory only", () => Effect.gen(function* () {
  const db = setup([...both([[90, 80]]), ...both([[90, 80]]).map((made) => ({ ...made, factoryId: "songs" }))]);
  expect((yield* compareArmScores(db)).map(({ factoryId }) => factoryId)).toEqual(["films", "songs"]);
  expect((yield* compareArmScores(db, "songs")).map(({ factoryId }) => factoryId)).toEqual(["songs"]);
}));
