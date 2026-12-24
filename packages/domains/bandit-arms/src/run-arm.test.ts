import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { factoryRuns } from "@domains/factory-runs/schema";
import { insertRuns, type RunRow } from "@domains/factory-runs/testing";
import { openTestDb } from "@factorify/testing/testing";
import { addArmEvidence, chooseArm, listFactoryArms, recordArmTrial, runArms, setArmStatus, shareOfEvidence, takeBackArmTrial } from "./run-arm";
import { banditArms } from "./schema";
import { createBanditArmsFactory } from "./testing";

const setup = () => {
  const { db } = openTestDb(banditArms, factoryRuns);
  const add = (id: string, row: Partial<typeof banditArms.$inferInsert> = {}) =>
    db.insert(banditArms).values(createBanditArmsFactory({ id, slug: id, factory_id: "news", updated_at: "then", ...row })).run();
  const arm = (id: string) =>
    db
      .select({ trials: banditArms.trials, successes: banditArms.successes, reward_sum: banditArms.reward_sum, updated_at: banditArms.updated_at })
      .from(banditArms)
      .where(eq(banditArms.id, id))
      .get();
  return { db, add, arm };
};

const none = { trials: 0, successes: 0, reward_sum: 0, updated_at: "then" };

describe("a run that ended", () => {
  // @spec INV-WF-041
  it("is one trial of its arm, and is taken back whole", () => {
    const { db, add, arm } = setup();
    add("bold");
    const passed = { factoryId: "news", armId: "bold", armReward: 0.75, passed: true };
    recordArmTrial(db, { ...passed, at: "t1" });
    expect(arm("bold")).toEqual({ trials: 1, successes: 1, reward_sum: 0.75, updated_at: "t1" });
    recordArmTrial(db, { ...passed, armReward: 0, passed: false, at: "t2" });
    expect(arm("bold")).toEqual({ trials: 2, successes: 1, reward_sum: 0.75, updated_at: "t2" });
    takeBackArmTrial(db, { ...passed, at: "t3" });
    expect(arm("bold")).toEqual({ trials: 1, successes: 0, reward_sum: 0, updated_at: "t3" });
  });

  it("changes no count of its arm when it is no trial, only when the arm last changed", () => {
    const { db, add, arm } = setup();
    add("bold");
    recordArmTrial(db, { factoryId: "news", armId: "bold", armReward: null, passed: false, at: "t1" });
    expect(arm("bold")).toEqual({ ...none, updated_at: "t1" });
  });

  it("counts for the arm of its own factory with exactly this id or slug", () => {
    const { db, add, arm } = setup();
    add("arm_1", { slug: "b_ld" });
    add("armx1", { slug: "bold" });
    add("elsewhere", { slug: "b_ld", factory_id: "shorts" });
    for (const armId of ["arm_1", "b_ld", "%", "default"]) recordArmTrial(db, { factoryId: "news", armId, armReward: 1, passed: true, at: "t1" });
    expect(arm("arm_1")).toEqual({ trials: 2, successes: 2, reward_sum: 2, updated_at: "t1" });
    takeBackArmTrial(db, { factoryId: "news", armId: "b_ld", armReward: 1, passed: true, at: "t2" });
    expect(arm("arm_1")).toEqual({ trials: 1, successes: 1, reward_sum: 1, updated_at: "t2" });
    expect(arm("armx1")).toEqual(none);
    expect(arm("elsewhere")).toEqual(none);
  });
});

it("gives one arm a status, and says when there is no such arm", () => {
  const { db, add } = setup();
  add("a_");
  add("ab");
  expect(setArmStatus(db, "a_", "candidate", "t1")).toBe(true);
  expect(setArmStatus(db, "%", "retired", "t1")).toBe(false);
  expect(db.select({ status: banditArms.status, at: banditArms.updated_at }).from(banditArms).orderBy(banditArms.id).all()).toEqual([
    { status: "candidate", at: "t1" },
    { status: "active", at: "then" },
  ]);
});

const EARNED = { trials: 7, successes: 5, rewardSum: 4.2, costMillicents: 1000 };

it("shares out what an arm earned in whole trials, with the rest in the same ratio to them", () => {
  expect(shareOfEvidence(EARNED, 1)).toEqual(EARNED);
  expect(shareOfEvidence(EARNED, 0)).toEqual({ trials: 0, successes: 0, rewardSum: 0, costMillicents: 0 });
  expect(shareOfEvidence(EARNED, 0.3)).toEqual({ trials: 2, successes: 1, rewardSum: 1.2, costMillicents: 300 });
  expect(shareOfEvidence({ ...EARNED, trials: 0, successes: 0, rewardSum: 0 }, 1)).toMatchObject({ trials: 0, rewardSum: 0 });
});

it("adds what an arm earned elsewhere to one arm", () => {
  const { db, add } = setup();
  for (const id of ["a", "b"]) add(id, { trials: 1, successes: 1, reward_sum: 0.5 });
  addArmEvidence(db, "a", EARNED, "now");
  expect(listFactoryArms(db, "news")).toMatchObject([{ id: "a", trials: 8, reward_sum: 4.7 }, { id: "b", trials: 1, reward_sum: 0.5 }]);
});

describe("the arm of a run that names none", () => {
  const PACING_OFF = { isOn: false, multiplierOf: () => 1 };
  afterEach(() => void vi.useRealTimers());

  // The time was the seed, so all that was queued within a millisecond went to one arm.
  it("differs within a batch that is queued at one moment, when its arms do equally well", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, add } = setup();
    for (const id of ["bold", "calm"]) add(id, { trials: 30, successes: 30, reward_sum: 15 });
    const next = runArms(db, "news", "auto", PACING_OFF);
    const given = Array.from({ length: 100 }, () => next().armId);
    for (const id of ["bold", "calm"]) expect(given.filter((armId) => armId === id).length).toBeGreaterThan(15);
  });

  /** Choose an arm for each of so many runs, one after the other. Each run ends as this says for its arm. */
  const choices = (db: ReturnType<typeof setup>["db"], runs: number, ending: (armId: string | undefined) => RunRow) =>
    Array.from({ length: runs }, (_, seed) => {
      const armId = chooseArm(db, "news", PACING_OFF, { seed })?.arm.id;
      insertRuns(db, { id: `run_${seed}`, factory_id: "news", arm_id: armId, ...ending(armId) });
      return armId;
    });
  const shareOf = (chosen: ReadonlyArray<string | undefined>, id: string) => chosen.filter((armId) => armId === id).length;

  // An arm was short of its share of all that was ever tried, so a new one had every run of the next weeks.
  // @spec INV-DISPATCH-109
  it.each(["timed_out", "rejected", "failed", "passed", "queued", "cancelled"])("is a new one for a tenth of the runs, however many there were before it and however its own end: %s", (status) => {
    const { db, add } = setup();
    add("known", { trials: 2000, successes: 2000, reward_sum: 2000 });
    add("new");
    // What a clock that was years ahead dated counts no longer than the rest.
    for (let run = 0; run < 150; run += 1) insertRuns(db, { id: `old_${run}`, factory_id: "news", arm_id: "known", status: "passed", arm_reward: 1, created_at: "2036-01-01T00:00:00.000Z" });
    const chosen = choices(db, 300, (armId) => ({ status: armId === "new" ? status : "passed" }));
    for (const from of [0, 100, 200]) expect(shareOf(chosen.slice(from, from + 100), "new")).toBe(10);
  });

  // @spec INV-DISPATCH-109
  it("is a new one for a tenth of the runs within a batch as well, and runs of arms that are retired do not count", () => {
    const { db, add } = setup();
    add("known", { trials: 2000, successes: 2000, reward_sum: 2000 });
    add("old", { trials: 2000, status: "retired" });
    add("new");
    for (let run = 0; run < 120; run += 1) insertRuns(db, { id: `known_${run}`, factory_id: "news", arm_id: "known", status: "passed" });
    for (let run = 0; run < 120; run += 1) insertRuns(db, { id: `old_${run}`, factory_id: "news", arm_id: "old", status: "passed" });
    const next = runArms(db, "news", "auto", PACING_OFF);
    const given = Array.from({ length: 300 }, () => next().armId);
    for (const from of [0, 100, 200]) {
      expect(shareOf(given.slice(from, from + 100), "new")).toBeGreaterThanOrEqual(10);
      // Each draw is by chance here, and once in 2,000 times the new one's is the highest.
      expect(shareOf(given.slice(from, from + 100), "new")).toBeLessThan(20);
    }
  });

  it("is one of its own factory, also when another factory's is short of its share", () => {
    const { db, add } = setup();
    add("theirs", { factory_id: "shorts" });
    expect(chooseArm(db, "news", PACING_OFF, { seed: 1 })).toBeNull();
    add("ours", { trials: 9, successes: 1, reward_sum: 1 });
    expect(chooseArm(db, "news", PACING_OFF, { seed: 1 })).toMatchObject({ arm: { id: "ours" } });
  });
});
