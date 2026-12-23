import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { openTestDb } from "@factorify/testing/testing";
import { addArmEvidence, listFactoryArms, recordArmTrial, setArmStatus, shareOfEvidence, takeBackArmTrial } from "./run-arm";
import { banditArms } from "./schema";
import { createBanditArmsFactory } from "./testing";

const setup = () => {
  const { db } = openTestDb(banditArms);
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
