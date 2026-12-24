import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { factoryRuns, runActivities } from "@domains/factory-runs/schema";
import { createRunActivitiesFactory, insertRuns } from "@domains/factory-runs/testing";
import { openTestDb } from "@factorify/testing/testing";
import { addArm, makeArms } from "./arms";
import { measureArms } from "./proposal-evidence";
import { recordArmTrial } from "./run-arm";
import { banditArms } from "./schema";
import { createBanditArmsFactory } from "./testing";

const setup = (...given: ReadonlyArray<Partial<typeof banditArms.$inferInsert>>) => {
  const { raw, db } = openTestDb(banditArms, factoryRuns, runActivities);
  raw.exec("CREATE TABLE factories (id TEXT PRIMARY KEY, default_rubric_id TEXT); CREATE TABLE rubrics (id TEXT PRIMARY KEY, pass_threshold REAL)");
  for (const row of given) db.insert(banditArms).values(createBanditArmsFactory({ factory_id: "news", ...row })).run();
  const arm = (id: string) => db.select().from(banditArms).where(eq(banditArms.id, id)).get();
  return { raw, db, arms: makeArms(db), arm };
};

describe("arms", () => {
  it.effect("are listed by factory, the one that earned most first and equal ones as they were added", () => Effect.gen(function* () {
    const { arms } = setup(
      { id: "z", reward_sum: 1 },
      { id: "a", reward_sum: 1 },
      { id: "best", reward_sum: 2.5 },
      { id: "other", factory_id: "an_y", reward_sum: 9 },
      { id: "wild", factory_id: "anyy" },
    );
    const ids = (factoryId?: string) => Effect.map(arms.list(factoryId), (rows) => rows.map(({ id }) => id));
    expect(yield* ids("news")).toEqual(["best", "z", "a"]);
    expect(yield* ids("an_y")).toEqual(["other"]);
    expect(yield* ids("%")).toEqual([]);
    expect(yield* ids()).toEqual(["other", "wild", "best", "z", "a"]);
    // The API passes on what it was asked for, and an empty name is no factory.
    expect(yield* ids("")).toEqual(yield* ids());
  }));

  it.effect("start without trials, made by an operator unless it says otherwise", () => Effect.gen(function* () {
    const { arms, arm } = setup();
    const made = yield* arms.create({ factoryId: "news", slug: "bold", status: "candidate", configJson: `{"tone":"kühn"}` });
    expect(made).toEqual(arm(made?.id ?? ""));
    expect(made).toMatchObject({
      factory_id: "news", slug: "bold", status: "candidate", parent_arm_id: null, optimizer: "operator", config_json: `{"tone":"kühn"}`,
      trials: 0, successes: 0, reward_sum: 0, total_cost_millicents: 0, proposal_json: null,
    });
    expect(yield* arms.create({ factoryId: "news", slug: "brave", status: "active", configJson: "{}", parentArmId: "base", optimizer: "mipro" })).toMatchObject({
      status: "active", parent_arm_id: "base", optimizer: "mipro",
    });
  }));

  // A run may name its arm, and would get one of the two.
  it.effect("are refused a name that finds another arm of their factory", () => Effect.gen(function* () {
    const { arms } = setup({ id: "arm_1", slug: "bold", status: "retired" }, { id: "arm_2", slug: "calm", factory_id: "sport" });
    const make = (slug: string) => arms.create({ factoryId: "news", slug, status: "active", configJson: "{}" });
    for (const taken of ["bold", "arm_1"]) {
      expect(yield* Effect.flip(make(taken))).toMatchObject({ code: "conflict", message: `Factory "news" already has an arm "${taken}". Give the new one another name` });
    }
    expect(yield* make("calm")).toMatchObject({ slug: "calm" });
    expect(yield* arms.list("news")).toHaveLength(2);
  }));

  it.effect("are found by the id or the slug that a run of their factory has, and by no other factory's", () => Effect.gen(function* () {
    const { arms } = setup({ id: "arm_1", slug: "bold" }, { id: "arm_2", slug: "bold", factory_id: "sport" });
    const found = (factoryId: string, name: string) => Effect.map(arms.find(factoryId, name), (found) => found?.id);
    expect([yield* found("news", "arm_1"), yield* found("news", "bold"), yield* found("sport", "bold")]).toEqual(["arm_1", "arm_1", "arm_2"]);
    expect([yield* found("news", "arm_2"), yield* found("news", "default")]).toEqual([undefined, undefined]);
  }));

  it.effect("say whether there was one to give a status", () => Effect.gen(function* () {
    const { arms, arm } = setup({ id: "a%", updated_at: "then" }, { id: "ab", updated_at: "then" });
    expect(yield* arms.setStatus("a%", "retired")).toBe(true);
    expect(arm("a%")?.status).toBe("retired");
    expect(arm("a%")?.updated_at).not.toBe("then");
    expect(arm("ab")).toMatchObject({ status: "active", updated_at: "then" });
    expect(yield* arms.setStatus("nobody", "active")).toBe(false);
  }));
});

describe("an arm that a vertical declares", () => {
  const declared = { id: "base", factory_id: "news", slug: "base", status: "active", config_json: "{}", updated_at: "then" };

  it("is added once and keeps what became of it", () => {
    const { db, arm } = setup();
    addArm(db, declared);
    expect(arm("base")).toMatchObject({ ...declared, trials: 0, optimizer: null });
    db.update(banditArms).set({ status: "retired", trials: 4 }).run();
    addArm(db, { ...declared, slug: "other", config_json: `{"a":1}`, updated_at: "later" });
    expect(arm("base")).toMatchObject({ ...declared, status: "retired", trials: 4 });
  });

  it("is refused, not left out, when it breaks any other rule of the table", () => {
    const { raw, db } = setup();
    raw.exec(`CREATE UNIQUE INDEX one_slug ON bandit_arms(factory_id, slug)`);
    addArm(db, declared);
    expect(() => addArm(db, { ...declared, id: "second" })).toThrow();
  });
});

describe("decay", () => {
  // Rounded back to whole trials, 10 or fewer would never shrink.
  it.effect("shrinks every arm with trials when the factor is below 1, and never leaves more successes or reward than trials", () => Effect.gen(function* () {
    const { arms, arm } = setup(
      { id: "small", trials: 10, successes: 6, reward_sum: 5.5 },
      { id: "tiny", trials: 1, successes: 1, reward_sum: 1 },
      { id: "big", trials: 200, successes: 100, reward_sum: 100 },
      { id: "new" },
    );
    expect(yield* arms.decay({ factoryId: "news", decayFactor: 0.95 })).toEqual({ updatedArms: 4, decayFactor: 0.95 });
    expect(arm("small")).toMatchObject({ trials: 9, successes: 5, reward_sum: 4.95 });
    expect(arm("tiny")).toMatchObject({ trials: 0, successes: 0, reward_sum: 0 });
    expect(arm("big")).toMatchObject({ trials: 190, successes: 95, reward_sum: 95 });
    expect(arm("new")).toMatchObject({ trials: 0, successes: 0, reward_sum: 0 });
  }));

  // The cost of all its runs over the passes that were left made an arm dearer each time, and a new one cheap beside it.
  it.effect("leaves what a pass has cost as it was", () => Effect.gen(function* () {
    const { db, arms, arm } = setup({ id: "a", trials: 200, successes: 100, reward_sum: 100, total_cost_millicents: 1_000_000 }, { id: "tiny", trials: 1, successes: 1, total_cost_millicents: 700 });
    const costPerPass = () => measureArms(db, "news").map(({ costMillicentsPerPass }) => costMillicentsPerPass);
    expect(costPerPass()).toEqual([10_000, 700]);
    yield* arms.decay({ decayFactor: 0.5 });
    expect(costPerPass()).toEqual([10_000, Infinity]);
    expect([arm("a")?.total_cost_millicents, arm("tiny")?.total_cost_millicents]).toEqual([500_000, 0]);
  }));

  it.effect("leaves arms alone when the factor is 1", () => Effect.gen(function* () {
    const { arms, arm } = setup({ id: "small", trials: 10, successes: 6, reward_sum: 6 });
    yield* arms.decay({ factoryId: "news", decayFactor: 1 });
    expect(arm("small")).toMatchObject({ trials: 10, successes: 6, reward_sum: 6 });
  }));

  it.effect("is for active arms, of one factory when it is named", () => Effect.gen(function* () {
    const ten = { trials: 10, updated_at: "then" };
    const { arms, arm } = setup({ id: "a", ...ten }, { id: "b", ...ten, factory_id: "n_ws" }, { id: "c", ...ten, status: "candidate" });
    expect(yield* arms.decay({ factoryId: "n_ws", decayFactor: 0.5 })).toEqual({ updatedArms: 1, decayFactor: 0.5 });
    expect([arm("a")?.trials, arm("b")?.trials, arm("c")?.trials]).toEqual([10, 5, 10]);
    expect(yield* arms.decay({ decayFactor: 0.5 })).toMatchObject({ updatedArms: 2 });
    expect([arm("a")?.trials, arm("b")?.trials]).toEqual([5, 3]);
    expect(arm("c")).toMatchObject(ten);
  }));

  it.effect("keeps the factor between 0.5 and 1, and takes 0.95 when none is given", () => Effect.gen(function* () {
    const { arms } = setup();
    const used = (decayFactor?: number) => Effect.map(arms.decay({ decayFactor }), ({ decayFactor }) => decayFactor);
    expect([yield* used(0), yield* used(7), yield* used()]).toEqual([0.5, 1, 0.95]);
  }));

  it.effect("changes every arm or none", () => Effect.gen(function* () {
    const { raw, arms, arm } = setup({ id: "a", trials: 10 }, { id: "b", trials: 10 });
    raw.exec(`CREATE TRIGGER stop BEFORE UPDATE ON bandit_arms WHEN NEW.id = 'b' BEGIN SELECT RAISE(ABORT, 'no room'); END`);
    expect(yield* Effect.flip(arms.decay({ decayFactor: 0.5 }))).toMatchObject({ code: "db_error", message: "SQLite tx failed: no room" });
    expect(arm("a")?.trials).toBe(10);
  }));
});

it.effect("counts trials on top of what decay left", () => Effect.gen(function* () {
  const { db, arms, arm } = setup({ id: "a", trials: 4, successes: 4, reward_sum: 4 });
  yield* arms.decay({ decayFactor: 0.5 });
  recordArmTrial(db, { factoryId: "news", armId: "a", armReward: 0.5, passed: true, at: "t" });
  expect(arm("a")).toMatchObject({ trials: 3, successes: 3, reward_sum: 2.5 });
}));

it("measures the arms of each factory by its own pass mark, from their latest runs", () => {
  const { raw, db } = setup({ id: "a", slug: "bold" }, { id: "b", slug: "calm" }, { id: "c", slug: "bold", factory_id: "tales" });
  raw.exec("INSERT INTO rubrics VALUES ('low', 60); INSERT INTO factories VALUES ('tales', 'low'), ('news', 'none')");
  const day = (at: number) => new Date(at * 86_400_000).toISOString();
  const ended = { status: "passed", rubric_score: 70, human_verdict: "good", created_at: day(200) };
  // Older than the latest hundred, half of which name the arm by its slug.
  insertRuns(db, { ...ended, id: "old", factory_id: "news", arm_id: "a", created_at: day(1) });
  for (let at = 0; at < 100; at++) insertRuns(db, { ...ended, id: `run-${at}`, factory_id: "news", arm_id: at % 2 === 0 ? "a" : "bold", created_at: day(10 + at), human_verdict: at < 25 ? "good" : "bad" });
  insertRuns(db, { ...ended, id: "tale", factory_id: "tales", arm_id: "bold" }, { ...ended, id: "unscored", factory_id: "tales", arm_id: "c", rubric_score: null, blocker_count: 1 }, { ...ended, id: "open", factory_id: "tales", arm_id: "c", status: "running", human_verdict: "bad" });
  const spent = (run_id: string, duration_ms: number, activity_kind = "attempt") => db.insert(runActivities).values(createRunActivitiesFactory({ run_id, duration_ms, activity_kind })).run();
  spent("old", 9_000);
  spent("run-1", 100);
  spent("run-1", 200);
  spent("run-2", 500);
  spent("run-2", 7_000, "step");
  spent("tale", 40);

  const figures = (factoryId?: string) => measureArms(db, factoryId).map(({ armId, factoryId: of, humanAgreement0to1, avgWorkMs }) => [of, armId, humanAgreement0to1, avgWorkMs]);
  expect(figures()).toEqual([["news", "a", 0.75, 400], ["news", "b", 0, Infinity], ["tales", "c", 1, 40]]);
  expect(figures("tales")).toEqual([["tales", "c", 1, 40]]);
});
