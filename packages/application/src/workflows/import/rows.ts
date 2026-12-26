/** Which rows of another control plane's database are taken into this one, and their way into it. */
import { addArmEvidence, type ArmEvidence, shareOfEvidence } from "@domains/bandit-arms";
import { openStop } from "@domains/factories";
import { findExternalRef, findStoredRows, keyOf, nameOfRef, readStoredRows, runAnswers, type StoredRow, storedRowWriter } from "@domains/factory-runs";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { controlPlaneSchema } from "../../platform/db/schema";
import { type Decision, TABLES } from "./tables";

const { factoryRuns, banditArms, runExternalRefs, factoryStops } = controlPlaneSchema;

export interface Databases {
  readonly from: ControlPlaneSqlite;
  readonly to: ControlPlaneSqlite;
}

export interface SortedRuns {
  /** Every run of the other: whether it is taken, or is here already, and then how many attempts it has here. */
  readonly runs: ReadonlyMap<string, { readonly taken: boolean; readonly attempts: number }>;
  /** Runs whose id another run has here. */
  readonly clashes: ReadonlyArray<string>;
  /** Runs that a worker holds until a time that has yet to come. */
  readonly held: ReadonlyArray<{ readonly runId: string; readonly until: string }>;
  /** Of the runs that count for an arm, the share that is taken. */
  readonly shareOfArm: (arm: StoredRow) => number;
}

/** The columns that hold an arm's id. */
const ARM_COLUMNS = ["arm_id", "counted_arm_id", "parent_arm_id", "baseline_arm_id", "winner_arm_id"] as const;

/** What never changes about a run, and so tells whether two with one id are the same. */
const BORN_WITH = ["factory_id", "created_at", "input_sha256"] as const;

/** An arm as a run or an arm of a factory names it: by its id or its slug. */
const armRef = ({ factory_id }: StoredRow, name: StoredRow[string] | undefined): string => JSON.stringify([factory_id, name]);

const refIn = ({ system, kind, external_id }: StoredRow) => ({ system: String(system), kind: String(kind), externalId: String(external_id) });

export const sortRuns = ({ from, to }: Databases, now: string): SortedRuns => {
  const runs = new Map<string, { readonly taken: boolean; readonly attempts: number }>();
  const clashes: Array<string> = [];
  const held: Array<SortedRuns["held"][number]> = [];
  const trials = new Map<string, { all: number; taken: number }>();
  for (const batch of readStoredRows(from, factoryRuns)) {
    const here = findStoredRows(to, factoryRuns, batch.map((run) => keyOf(factoryRuns, run)));
    for (const run of batch) {
      const runId = keyOf(factoryRuns, run);
      const ours = here.get(runId);
      if (ours && BORN_WITH.some((name) => ours[name] !== run[name])) clashes.push(runId);
      runs.set(runId, { taken: ours === undefined, attempts: Number((ours ?? run)["attempts"]) });
      const until = run["lease_expires_at"];
      if (run["status"] === "running" && typeof until === "string" && until > now) held.push({ runId, until });
      // One that a person rejected counts since it has a reward, which is 0.
      if (run["status"] !== "passed" && run["status"] !== "failed" && run["arm_reward"] === null) continue;
      const counted_arm_id = run["counted_arm_id"] ?? null;
      // One that a fallback answered in, from before such a run counted for an arm of its own.
      if (counted_arm_id === null && runAnswers(String(run["answered_by_json"] ?? "")).some(({ fellBack }) => fellBack)) continue;
      const ref = armRef(run, counted_arm_id ?? run["arm_id"]);
      const counted = trials.get(ref) ?? { all: 0, taken: 0 };
      trials.set(ref, { all: counted.all + 1, taken: counted.taken + (ours ? 0 : 1) });
    }
  }
  return {
    runs,
    clashes,
    held,
    shareOfArm: (arm) => {
      const refs = new Set([armRef(arm, arm["id"]), armRef(arm, arm["slug"])]);
      const counted = [...refs].flatMap((ref) => trials.get(ref) ?? []);
      const all = counted.reduce((sum, each) => sum + each.all, 0);
      return all === 0 ? 0 : counted.reduce((sum, each) => sum + each.taken, 0) / all;
    },
  };
};

export interface TableTally {
  readonly decision: Decision;
  taken: number;
  left: number;
  /** Rows that are here already and differ, by their keys, and what runs of both have made elsewhere, by its name. Ours stay. */
  readonly differ: Array<string>;
  /** Keys of rows whose run is taken, while another row has the key here. */
  readonly clashes: Array<string>;
}

export interface AddedEvidence {
  readonly armId: string;
  readonly evidence: ArmEvidence;
}

const evidenceOf = ({ trials, successes, reward_sum, total_cost_millicents }: StoredRow): ArmEvidence => ({
  trials: Number(trials),
  successes: Number(successes),
  rewardSum: Number(reward_sum),
  costMillicents: Number(total_cost_millicents),
});

/**
 * Goes through every row of the other database once, some at a time, and says what is taken. With `at` the rows
 * are written too, in the transaction of the caller; without it nothing is.
 */
export const carryRows = (
  { from, to }: Databases,
  { runs, shareOfArm }: SortedRuns,
  at?: string,
): { readonly tables: ReadonlyArray<TableTally>; readonly evidence: ReadonlyArray<AddedEvidence> } => {
  const evidence: Array<AddedEvidence> = [];
  const takenKeys = new Map<SQLiteTable, Set<string>>();
  // An arm is also known by its factory and slug.
  const ourArms = [...readStoredRows(to, banditArms)].flat();
  const armsBySlug = new Map(ourArms.map((arm) => [armRef(arm, arm["slug"]), arm]));
  const ourArmIds = new Set(ourArms.map((arm) => keyOf(banditArms, arm)));
  /** The ids of arms that have another one here. */
  const armIdsHere = new Map(
    [...readStoredRows(from, banditArms)].flat().flatMap((arm) => {
      const [id, ours] = [keyOf(banditArms, arm), armsBySlug.get(armRef(arm, arm["slug"]))];
      return ours && !ourArmIds.has(id) ? [[id, keyOf(banditArms, ours)] as const] : [];
    }),
  );
  /** A row with the arms that it names under the ids they have here, or what its run earns would go to no arm. */
  const withOurArms = (row: StoredRow): StoredRow => {
    const named = ARM_COLUMNS.flatMap((name) => {
      const id = armIdsHere.get(String(row[name]));
      return id === undefined ? [] : [[name, id] as const];
    });
    return named.length === 0 ? row : { ...row, ...Object.fromEntries(named) };
  };
  /** The row of ours that this one is, or cannot stand beside, although it has another key. */
  const twinOf = (table: SQLiteTable, row: StoredRow): StoredRow | undefined => {
    if (table === banditArms) return armsBySlug.get(armRef(row, row["slug"]));
    if (table === factoryStops && row["started_at"] === null) return openStop(to, String(row["factory_id"]));
    return table === runExternalRefs ? findExternalRef(to, refIn(row)) : undefined;
  };

  const carryTable = (decision: Decision): TableTally => {
    const { table } = decision;
    const tally: TableTally = { decision, taken: 0, left: 0, differ: [], clashes: [] };
    const taken = new Set<string>();
    takenKeys.set(table, taken);
    const write = at === undefined ? undefined : storedRowWriter(to, table);

    for (const batch of readStoredRows(from, table)) {
      if (decision.take === "never") {
        tally.left += batch.length;
        continue;
      }
      const here = findStoredRows(to, table, batch.map((row) => keyOf(table, row)));
      const runOf = (row: StoredRow) => (decision.take === "with_run" ? row[decision.run] : undefined);
      // The other's record of these runs is gone, and what is left of them must not end up with a run of ours.
      const strangers = findStoredRows(to, factoryRuns, batch.map(runOf).filter((runId) => typeof runId === "string" && !runs.has(runId)).map(String));

      for (const theirs of batch) {
        const row = withOurArms(theirs);
        const key = keyOf(table, row);
        const runId = String(runOf(row));
        const run = runs.get(runId);
        const staysBehind = decision.take === "with_parent" ? !takenKeys.get(decision.parent)?.has(String(row[decision.column])) : run ? !run.taken : strangers.has(runId);
        const ours = here.get(key) ?? twinOf(table, row);
        if (!staysBehind && !ours) {
          tally.taken += 1;
          if (decision.take === "unless_here") taken.add(key);
          write?.(decision.take === "unless_here" ? { ...row, ...decision.arrives } : row);
          continue;
        }
        tally.left += 1;
        if (!ours) continue;
        if (run?.taken && here.has(key)) tally.clashes.push(key);
        else if (run?.taken) tally.differ.push(nameOfRef(refIn(row)));
        if (decision.take === "unless_here" && !decision.asGiven?.(row) && Object.keys(row).some((name) => !decision.aside.includes(name) && row[name] !== ours[name])) {
          tally.differ.push(key);
        }
        if (table === banditArms) evidence.push({ armId: keyOf(table, ours), evidence: shareOfEvidence(evidenceOf(row), shareOfArm(row)) });
      }
    }
    return tally;
  };

  const tables = TABLES.map(carryTable);
  const added = evidence.filter((each) => each.evidence.trials > 0 || each.evidence.costMillicents > 0);
  if (at !== undefined) for (const each of added) addArmEvidence(to, each.armId, each.evidence, at);
  return { tables, evidence: added };
};
