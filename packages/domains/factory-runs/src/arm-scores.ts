/**
 * What two arms made of the same items. Arms that are given different items cannot be told apart by their mean scores
 * before there are many of them, because one item is harder than another. Side by side, item by item, that falls away.
 */
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Array as Arr, type Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import type { ArmScores } from "./arm-scores-schema";
import { countedArmSql } from "./fallback-arms";
import { chanceOf } from "./run-comparisons";
import type { RunStatus } from "./run-status";
import { factoryRuns } from "./schema";

/** Its score is the last one that it gets by itself, whatever a person thinks of it. What was stopped may have had a better one coming. */
const SCORED: ReadonlyArray<RunStatus> = ["waiting-human-review", "passed", "failed", "rejected"];

/** What a score was given by: the version of the factory and its rubric, as the run was made with them. */
const madeBy = (path: "$.factoryVersion" | "$.rubric.id" | "$.rubric.version") => {
  const manifest = factoryRuns.manifest_json;
  return sql`COALESCE(IIF(json_valid(${manifest}), json_extract(${manifest}, ${path}), NULL), '')`.mapWith(String);
};

const pairs = <A>(all: ReadonlyArray<A>): ReadonlyArray<readonly [A, A]> => all.flatMap((one, n) => all.slice(n + 1).map((other) => [one, other] as const));

const compare = (db: ControlPlaneSqlite, factoryId: string | undefined): ReadonlyArray<ArmScores> => {
  /** One row for each item and arm: an arm that made an item several times counts by its mean. */
  const by = [factoryRuns.factory_id, factoryRuns.input_sha256, madeBy("$.factoryVersion"), madeBy("$.rubric.id"), madeBy("$.rubric.version")] as const;
  const made = db
    .select({
      factoryId: factoryRuns.factory_id,
      item: sql`json_array(${sql.join([...by], sql`, `)})`.mapWith(String),
      arm: countedArmSql,
      score: sql`AVG(${factoryRuns.rubric_score})`.mapWith(Number),
    })
    .from(factoryRuns)
    .where(and(isNotNull(factoryRuns.rubric_score), inArray(factoryRuns.status, [...SCORED]), factoryId === undefined ? undefined : eq(factoryRuns.factory_id, factoryId)))
    .groupBy(...by, countedArmSql)
    .orderBy(asc(countedArmSql))
    .all();

  const differences = new Map<string, { readonly factoryId: string; readonly one: string; readonly other: string; readonly by: Array<number> }>();
  for (const ofItem of Object.values(Arr.groupBy(made, ({ item }) => item))) {
    for (const [one, other] of pairs(ofItem)) {
      const key = JSON.stringify([one.factoryId, one.arm, other.arm]);
      const met = differences.get(key) ?? { factoryId: one.factoryId, one: one.arm, other: other.arm, by: [] };
      met.by.push(one.score - other.score);
      differences.set(key, met);
    }
  }
  return [...differences.values()]
    .map(({ factoryId: of, one, other, by: found }): ArmScores => {
      const [won, lost] = [found.filter((by) => by > 0).length, found.filter((by) => by < 0).length];
      const mean = found.reduce((sum, by) => sum + by, 0) / found.length;
      const count = { factoryId: of, items: found.length, same: found.length - won - lost, chance: chanceOf(won, lost) };
      return won >= lost
        ? { ...count, one, other, oneBetter: won, otherBetter: lost, meanDifference: mean }
        : { ...count, one: other, other: one, oneBetter: lost, otherBetter: won, meanDifference: -mean };
    })
    .sort((x, y) => x.factoryId.localeCompare(y.factoryId) || y.items - x.items || x.one.localeCompare(y.one) || x.other.localeCompare(y.other));
};

/** The measured scores of each two arms, on the items that both have made under the same rules. */
export const compareArmScores = (db: ControlPlaneSqlite, factoryId?: string): Effect.Effect<ReadonlyArray<ArmScores>, ControlPlaneError> => attempt("tx", () => compare(db, factoryId));
