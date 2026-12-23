import { expect, it } from "vitest";
import { openTestDb } from "@factorify/testing/testing";
import { addArmEvidence, listFactoryArms, shareOfEvidence } from "./run-arm";
import { banditArms } from "./schema";

const EARNED = { trials: 7, successes: 5, rewardSum: 4.2, costMillicents: 1000 };

it("shares out what an arm earned in whole trials, with the rest in the same ratio to them", () => {
  expect(shareOfEvidence(EARNED, 1)).toEqual(EARNED);
  expect(shareOfEvidence(EARNED, 0)).toEqual({ trials: 0, successes: 0, rewardSum: 0, costMillicents: 0 });
  expect(shareOfEvidence(EARNED, 0.3)).toEqual({ trials: 2, successes: 1, rewardSum: 1.2, costMillicents: 300 });
  expect(shareOfEvidence({ ...EARNED, trials: 0, successes: 0, rewardSum: 0 }, 1)).toMatchObject({ trials: 0, rewardSum: 0 });
});

it("adds what an arm earned elsewhere to one arm", () => {
  const { db } = openTestDb(banditArms);
  for (const id of ["a", "b"]) db.insert(banditArms).values({ id, factory_id: "fac", slug: id, config_json: "{}", trials: 1, successes: 1, reward_sum: 0.5, updated_at: "then" }).run();
  addArmEvidence(db, "a", EARNED, "now");
  expect(listFactoryArms(db, "fac")).toMatchObject([{ id: "a", trials: 8, reward_sum: 4.7 }, { id: "b", trials: 1, reward_sum: 0.5 }]);
});
