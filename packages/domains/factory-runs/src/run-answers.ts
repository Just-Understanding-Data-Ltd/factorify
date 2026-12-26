/** Who answered the agents of a run. It is kept with the run, because its journal is deleted in time. Everything here joins the caller's transaction. */
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { type Answerer, AnswererSchema, type AskedAgent } from "@factorify/sdk/protocol";
import { eq, not, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { Schema, Struct } from "effect";
import { countForAnswers } from "./fallback-arms";
import { encodeRunAnswers, type RunAnswer } from "./run-answers-schema";
import { askedAgents, liveEntries } from "./run-entries";
import { factoryRuns } from "./schema";

const isSame = Schema.toEquivalence(AnswererSchema);
const answererIn = (from: Answerer): Answerer => Struct.pick(from, ["instanceId", "model", "reasoning", "options"]);

/** Every question that was answered, each kind of them once and counted. */
const tally = (asked: ReadonlyArray<AskedAgent>): ReadonlyArray<RunAnswer> => {
  const answers: Array<RunAnswer> = [];
  for (const one of asked) {
    if (one.failedWith !== undefined) continue;
    const used = answererIn(one);
    const requested = one.standsInFor ? answererIn(one.standsInFor) : used;
    const place = answers.findIndex((each) => each.agent === one.agent && isSame(each.requested, requested) && isSame(each.used, used));
    const before = answers[place];
    if (before) answers[place] = { ...before, questions: before.questions + 1 };
    else {
      answers.push({
        ...(one.agent === undefined ? {} : { agent: one.agent }),
        requested,
        used,
        fellBack: one.standsInFor !== undefined,
        ...(one.standsInFor ? { because: one.standsInFor.because } : {}),
        questions: 1,
      });
    }
  }
  return answers;
};

/** Note who answered in the steps of a run that stand, and which arm it counts for. Called when a step has asked somebody, and when steps are done again. */
export const noteRunAnswers = (db: ControlPlaneSqlite, runId: string, at: string): void => {
  const answers = tally(liveEntries(db, runId).flatMap(askedAgents));
  db.update(factoryRuns)
    .set({ answered_by_json: answers.length === 0 ? null : encodeRunAnswers(answers) })
    .where(eq(factoryRuns.id, runId))
    .run();
  countForAnswers(db, runId, answers, at);
};

/** That a fallback answered in the run with this `answered_by_json`. Then its result says nothing of what its arm chose, and counts for another one. */
export const fellBackIn = (column: SQLWrapper): SQL => sql`(COALESCE(${column}, '') LIKE '%"fellBack":true%')`;
export const ranAsMeant: SQL = not(fellBackIn(factoryRuns.answered_by_json));
